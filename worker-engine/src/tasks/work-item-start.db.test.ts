import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import pg from "pg";
import { isDbReachable } from "@/__tests__/setup.ts";
import type { AgentMessageFullInput, SubmitAgentTurnDeps } from "@/api/lib/agent-turn-submit.ts";
import type { AuthContext } from "@/api/middleware/auth.ts";
import type { AgentEventEnvelope } from "@/shared/types/events.ts";
import { createWorkItemStageObserver } from "./work-item-stage.ts";
import { startWorkItem } from "./work-item-start.ts";
import { createWorkItem, patchWorkItem } from "./work-items.ts";

// Real rows; skips without a database (REQUIRE_DB=1 turns the skip into a failure).
const DB_AVAILABLE = await isDbReachable();

const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL, max: 3 });
const team = crypto.randomUUID(),
  project = crypto.randomUUID(),
  user = crypto.randomUUID();
const ctx = {
  userId: user,
  userRole: "user",
  teamId: team,
  teamRole: "owner",
  email: `${user}@test.local`,
  name: "Owner",
  teamName: "Start",
  sessionToken: "test",
} satisfies AuthContext;
const deps = { pool, store: {}, queue: {}, bus: {} } as unknown as SubmitAgentTurnDeps;

describe.skipIf(!DB_AVAILABLE)("work-item-start (real PostgreSQL)", () => {
  beforeAll(async () => {
    await pool.query("INSERT INTO teams(id,name,slug)VALUES($1::uuid,'Start',$1::text)", [team]);
    await pool.query("INSERT INTO users(id,email,team_id)VALUES($1,$2,$3)", [user, ctx.email, team]);
    await pool.query("INSERT INTO memberships(user_id,team_id,role)VALUES($1,$2,'owner')", [user, team]);
    await pool.query("INSERT INTO projects(id,team_id,created_by,name,slug)VALUES($1::uuid,$2,$3,'Start',$1::text)", [
      project,
      team,
      user,
    ]);
  });
  afterAll(async () => {
    await pool.query("DELETE FROM work_items WHERE team_id=$1", [team]);
    await pool.query("DELETE FROM tasks WHERE team_id=$1", [team]);
    await pool.query("DELETE FROM teams WHERE id=$1", [team]);
    await pool.query("DELETE FROM users WHERE id=$1", [user]);
    await pool.end();
  });
  const create = () => createWorkItem(pool, ctx, { project_id: project, title: "Task", description: "First prompt" });
  test("agent start passes the real actor, description and stable admission identity", async () => {
    const { work_item: w } = await create();
    let observed: AgentMessageFullInput | undefined;
    const result = await startWorkItem(
      deps,
      ctx,
      w.id,
      { assignee: { kind: "agent", provider: "codex" } },
      async (_deps, input) => {
        observed = input;
        return {
          kind: "accepted",
          sessionId: crypto.randomUUID(),
          messageId: crypto.randomUUID(),
          queued: true,
          replay: false as const,
        };
      },
    );
    expect(observed?.ctx.userId).toBe(user);
    expect(observed?.content).toBe("First prompt");
    expect(observed?.provider).toBe("codex");
    expect(observed?.idempotencyKey).toBe(`work-item-start:${w.id}`);
    expect(result.queued).toBe(true);
    // Stub admission emits no claim lifecycle; Start never races that authoritative projection.
    expect((await pool.query("SELECT stage FROM work_items WHERE id=$1", [w.id])).rows[0].stage).toBe("todo");
  });
  test("talent start directs to existing brief and never admits an agent", async () => {
    const { work_item: w } = await create();
    let calls = 0;
    await expect(
      startWorkItem(deps, ctx, w.id, { assignee: { kind: "talent", user_id: user } }, async () => {
        calls++;
        throw new Error("unreachable");
      }),
    ).rejects.toMatchObject({ statusCode: 409 });
    expect(calls).toBe(0);
  });
  test("person start reuses teammate assignment and notifies once after commit", async () => {
    const { work_item: w } = await create();
    const peer = crypto.randomUUID();
    await pool.query("INSERT INTO users(id,email,team_id)VALUES($1,$2,$3)", [peer, `${peer}@test.local`, team]);
    await pool.query("INSERT INTO memberships(user_id,team_id,role)VALUES($1,$2,'member')", [peer, team]);
    let count = 0;
    const result = await startWorkItem(
      {
        ...deps,
        taskAssignmentNotifier: {
          notifyTaskAssigned: () => {
            count++;
          },
        },
      },
      ctx,
      w.id,
      { assignee: { kind: "person", user_id: peer }, add_to_project: true },
    );
    expect(result.session_id).not.toBeNull();
    expect(count).toBe(1);
    expect((await pool.query("SELECT assigned_to FROM tasks WHERE id=$1", [w.id])).rows[0].assigned_to).toBe(peer);
    await pool.query("DELETE FROM work_items WHERE id=$1", [w.id]);
    await pool.query("DELETE FROM tasks WHERE id=$1", [w.id]);
    await pool.query("DELETE FROM users WHERE id=$1", [peer]);
  });
  test("a person assigned from the menu and then started is pushed under one key", async () => {
    const { work_item: w } = await create();
    const peer = crypto.randomUUID();
    await pool.query("INSERT INTO users(id,email,team_id)VALUES($1,$2,$3)", [peer, `${peer}@test.local`, team]);
    await pool.query("INSERT INTO memberships(user_id,team_id,role)VALUES($1,$2,'member')", [peer, team]);
    const assigned = await patchWorkItem(pool, ctx, w.id, {
      version: w.version,
      assignee: { kind: "person", user_id: peer },
    });
    const versions: Array<number | undefined> = [];
    await startWorkItem(
      {
        ...deps,
        taskAssignmentNotifier: {
          notifyTaskAssigned: (input: { assignmentVersion?: number }) => {
            versions.push(input.assignmentVersion);
          },
        },
      } as never,
      ctx,
      w.id,
      { assignee: { kind: "person", user_id: peer }, add_to_project: true },
    );
    expect(versions).toEqual([assigned.work_item.version]);
    await pool.query("DELETE FROM work_items WHERE id=$1", [w.id]);
    await pool.query("DELETE FROM tasks WHERE id=$1", [w.id]);
    await pool.query("DELETE FROM users WHERE id=$1", [peer]);
  });
  test("authoritative lifecycle projects progress and settlement never auto done", async () => {
    const { work_item: w } = await create();
    const session = crypto.randomUUID();
    await pool.query("INSERT INTO agent_sessions(id,task_id,cwd_path,status)VALUES($1,$2,'/tmp/start','running')", [
      session,
      w.id,
    ]);
    const observer = createWorkItemStageObserver(pool);
    const event = { session_id: session, message_type: "lifecycle" } as AgentEventEnvelope;
    await observer(event);
    expect((await pool.query("SELECT stage FROM work_items WHERE id=$1", [w.id])).rows[0].stage).toBe("in_progress");
    await pool.query("UPDATE agent_sessions SET status='idle' WHERE id=$1", [session]);
    await observer(event);
    expect((await pool.query("SELECT stage FROM work_items WHERE id=$1", [w.id])).rows[0].stage).toBe("needs_review");
    await observer(event);
    expect((await pool.query("SELECT version FROM work_items WHERE id=$1", [w.id])).rows[0].version).toBe(3);
  });

  test("late lifecycle hints preserve a person's done and on-hold decisions", async () => {
    for (const stage of ["done", "on_hold"]) {
      const { work_item: w } = await create();
      const session = crypto.randomUUID();
      await pool.query("INSERT INTO agent_sessions(id,task_id,cwd_path,status)VALUES($1,$2,'/tmp/manual','running')", [
        session,
        w.id,
      ]);
      await pool.query("UPDATE work_items SET stage=$2,completed_at=CASE WHEN $2='done' THEN now() END WHERE id=$1", [
        w.id,
        stage,
      ]);
      const observer = createWorkItemStageObserver(pool);
      const event = { session_id: session, message_type: "lifecycle" } as AgentEventEnvelope;
      await observer(event);
      await pool.query("UPDATE agent_sessions SET status='idle' WHERE id=$1", [session]);
      await observer(event);
      const row = (await pool.query("SELECT stage,version,completed_at FROM work_items WHERE id=$1", [w.id])).rows[0];
      expect(row.stage).toBe(stage);
      expect(row.version).toBe(1);
      expect(row.completed_at !== null).toBe(stage === "done");
    }
  });
  test("legacy parked/done chat status also prevents delayed lifecycle from moving its card", async () => {
    for (const status of ["completed", "on_hold"]) {
      const { work_item: w } = await create();
      const session = crypto.randomUUID();
      await pool.query("INSERT INTO agent_sessions(id,task_id,cwd_path,status)VALUES($1,$2,'/tmp/legacy','idle')", [
        session,
        w.id,
      ]);
      await pool.query("UPDATE tasks SET status=$2 WHERE id=$1", [w.id, status]);
      await createWorkItemStageObserver(pool)({ session_id: session, message_type: "lifecycle" } as AgentEventEnvelope);
      expect((await pool.query("SELECT stage FROM work_items WHERE id=$1", [w.id])).rows[0].stage).toBe("todo");
    }
  });
  test("archived starts are refused before admission", async () => {
    const { work_item: w } = await create();
    await pool.query("UPDATE work_items SET archived_at=now() WHERE id=$1", [w.id]);
    let calls = 0;
    await expect(
      startWorkItem(deps, ctx, w.id, { assignee: { kind: "agent", provider: "codex" } }, async () => {
        calls++;
        throw new Error("must not run");
      }),
    ).rejects.toMatchObject({ statusCode: 409 });
    expect(calls).toBe(0);
  });
  test("agent admission winning lifecycle race still records chosen provider and preserves manual hold", async () => {
    const { work_item: w } = await create();
    await pool.query(
      "UPDATE work_items SET assignee_kind='agent',agent_provider='claude',stage='in_progress' WHERE id=$1",
      [w.id],
    );
    const submit = async () => ({
      kind: "accepted" as const,
      sessionId: crypto.randomUUID(),
      messageId: crypto.randomUUID(),
      queued: true,
      replay: false as const,
    });
    await startWorkItem(deps, ctx, w.id, { assignee: { kind: "agent", provider: "codex" } }, submit);
    expect((await pool.query("SELECT agent_provider FROM work_items WHERE id=$1", [w.id])).rows[0].agent_provider).toBe(
      "codex",
    );
    await pool.query("UPDATE work_items SET stage='on_hold' WHERE id=$1", [w.id]);
    await startWorkItem(deps, ctx, w.id, { assignee: { kind: "agent", provider: "codex" } }, submit);
    expect((await pool.query("SELECT stage FROM work_items WHERE id=$1", [w.id])).rows[0].stage).toBe("on_hold");
  });
  test("first nonblank persisted prompt fills description with one revision and event, replay is a no-op", async () => {
    const { work_item: w } = await createWorkItem(pool, ctx, { project_id: project, title: "Prompt later" });
    const session = crypto.randomUUID(),
      message = crypto.randomUUID();
    await pool.query("INSERT INTO agent_sessions(id,task_id,cwd_path,status)VALUES($1,$2,'/tmp/description','idle')", [
      session,
      w.id,
    ]);
    await pool.query(
      "INSERT INTO agent_messages(id,session_id,seq,role,message_type,content)VALUES($1,$2,1,'user','message',$3)",
      [message, session, JSON.stringify({ type: "message", role: "user", text: "  Saved first request  " })],
    );
    const event = {
      id: message,
      session_id: session,
      message_type: "message",
      role: "user",
      subagent_id: null,
    } as AgentEventEnvelope;
    const observer = createWorkItemStageObserver(pool);
    await observer(event);
    await observer(event);
    expect((await pool.query("SELECT description,version FROM work_items WHERE id=$1", [w.id])).rows[0]).toEqual({
      description: "Saved first request",
      version: 2,
    });
    expect(
      (
        await pool.query("SELECT type,version_after FROM work_item_events WHERE work_item_id=$1 AND type='commented'", [
          w.id,
        ])
      ).rows,
    ).toEqual([{ type: "commented", version_after: 2 }]);
    const blankWork = await createWorkItem(pool, ctx, { project_id: project, title: "Blank" });
    const blankSession = crypto.randomUUID(),
      blank = crypto.randomUUID();
    await pool.query("INSERT INTO agent_sessions(id,task_id,cwd_path,status)VALUES($1,$2,'/tmp/blank','idle')", [
      blankSession,
      blankWork.work_item.id,
    ]);
    await pool.query(
      "INSERT INTO agent_messages(id,session_id,seq,role,message_type,content)VALUES($1,$2,1,'user','message',$3)",
      [blank, blankSession, JSON.stringify({ type: "message", role: "user", text: "   " })],
    );
    await observer({ ...event, id: blank, session_id: blankSession });
    expect(
      (await pool.query("SELECT description,version FROM work_items WHERE id=$1", [blankWork.work_item.id])).rows[0],
    ).toEqual({ description: null, version: 1 });
  });

  test("concurrent person starts serialize on the primary chat and reuse one seeded session", async () => {
    const { work_item: w } = await create();
    const body = { assignee: { kind: "person", user_id: user } };
    const [first, second] = await Promise.all([
      startWorkItem(deps, ctx, w.id, body),
      startWorkItem(deps, ctx, w.id, body),
    ]);
    expect(first.session_id).toBe(second.session_id);
    expect((await pool.query("SELECT id FROM agent_sessions WHERE task_id=$1", [w.id])).rows).toHaveLength(1);
    expect(
      (
        await pool.query(
          "SELECT m.id FROM agent_messages m JOIN agent_sessions s ON s.id=m.session_id WHERE s.task_id=$1 AND m.role='user'",
          [w.id],
        )
      ).rows,
    ).toHaveLength(1);
  });

  test("person start advances optimistic version once and makes pre-start patches stale", async () => {
    const { work_item: w } = await create();
    const body = { assignee: { kind: "person", user_id: user } };
    await startWorkItem(deps, ctx, w.id, body);
    const row = (await pool.query("SELECT version FROM work_items WHERE id=$1", [w.id])).rows[0];
    expect(row.version).toBe(2);
    await expect(patchWorkItem(pool, ctx, w.id, { version: 1, title: "Stale overwrite" })).rejects.toMatchObject({
      code: "STALE_VERSION",
    });
    expect(
      (
        await pool.query("SELECT type,version_after FROM work_item_events WHERE work_item_id=$1 AND type='assigned'", [
          w.id,
        ])
      ).rows,
    ).toEqual([{ type: "assigned", version_after: 2 }]);
    await startWorkItem(deps, ctx, w.id, body);
    expect((await pool.query("SELECT version FROM work_items WHERE id=$1", [w.id])).rows[0].version).toBe(2);
  });
  test("agent start records the changed revision in an event before reporting success", async () => {
    const { work_item: w } = await create();
    await startWorkItem(deps, ctx, w.id, { assignee: { kind: "agent", provider: "codex" } }, async () => ({
      kind: "accepted",
      sessionId: crypto.randomUUID(),
      messageId: crypto.randomUUID(),
      queued: true,
      replay: false as const,
    }));
    expect(
      (
        await pool.query("SELECT type,version_after FROM work_item_events WHERE work_item_id=$1 AND type='assigned'", [
          w.id,
        ])
      ).rows,
    ).toEqual([{ type: "assigned", version_after: 2 }]);
  });

  test("agent settling before Start returns keeps needs_review", async () => {
    const { work_item: w } = await create();
    await startWorkItem(deps, ctx, w.id, { assignee: { kind: "agent", provider: "codex" } }, async () => {
      await pool.query("UPDATE work_items SET stage='needs_review' WHERE id=$1", [w.id]);
      return {
        kind: "accepted",
        sessionId: crypto.randomUUID(),
        messageId: crypto.randomUUID(),
        queued: false,
        replay: false as const,
      };
    });
    expect((await pool.query("SELECT stage FROM work_items WHERE id=$1", [w.id])).rows[0].stage).toBe("needs_review");
  });
  test("person Start accepts a legacy null-project task mapped to the team inbox", async () => {
    const { work_item: w } = await create();
    const inbox = (
      await pool.query(
        "SELECT id FROM projects WHERE team_id=(SELECT team_id FROM work_items WHERE id=$1) AND kind='inbox'",
        [w.id],
      )
    ).rows[0].id;
    await pool.query("UPDATE tasks SET project_id=NULL WHERE id=$1", [w.id]);
    await pool.query("UPDATE work_items SET project_id=$2 WHERE id=$1", [w.id, inbox]);
    const result = await startWorkItem(deps, ctx, w.id, { assignee: { kind: "person", user_id: user } });
    expect(result.session_id).toBeTruthy();
    expect((await pool.query("SELECT project_id FROM tasks WHERE id=$1", [w.id])).rows[0].project_id).toBe(inbox);
  });
});
