import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import type { ChatEventBus } from "@/agent/chat-event-bus.ts";
import { createAgentInterruptRegistry } from "@/agent/interrupts.ts";
import type { AgentSession, AgentSessionStore } from "@/agent/session.ts";
import type { AuthContext } from "@/api/middleware/auth.ts";
import type { PgPool } from "@/db/pool.ts";
import type { AgentEventEnvelope } from "@/shared/types/events.ts";
import { publishTestChatContext } from "../../../agent/__tests__/chat-context-fixture.ts";
import { withErrorHandler } from "../../middleware/error-handler.ts";
import { createAgentArtifactDiscoveryHandler } from "../agent-artifact-discovery.ts";
import { createAgentCheckpointHandler } from "../agent-checkpoint.ts";
import {
  createAgentInterruptHandler,
  createAgentInterruptRouteEntries,
  decideInterruptOutcome,
} from "../agent-interrupt.ts";

let root: string;

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "agent-v2-routes-"));
});

afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

describe("v2 agent route handlers", () => {
  test("artifact discovery returns preview targets for the session cwd", async () => {
    const session = await makeSessionWithFiles({ "index.html": "<h1>OK</h1>" });
    const handler = createAgentArtifactDiscoveryHandler(
      new FakeAccessPool(session) as unknown as PgPool,
      new FakeStore(session) as unknown as AgentSessionStore,
    );
    const res = await handler(new Request("http://test"), session.id, authCtx());
    const json = (await res.json()) as { preferredPath: string; previews: Array<{ path: string }> };
    expect(json.preferredPath).toBe("index.html");
    expect(json.previews.map((preview) => preview.path)).toContain("index.html");
  });

  test("artifact discovery resolves the initialized chat manifest without mutating context state", async () => {
    const session = await makeSessionWithFiles({});
    const projectId = randomUUID();
    const slug = "chat-a";
    session.cwd_path = join(root, "projects", projectId);
    await mkdir(session.cwd_path, { recursive: true, mode: 0o700 });
    const chatContextRoot = await publishTestChatContext(session.cwd_path, slug);
    await writeFile(join(session.cwd_path, "index.html"), "<h1>Legacy</h1>", "utf-8");
    await writeFile(join(session.cwd_path, "scoped.html"), "<h1>Scoped</h1>", "utf-8");
    await writeFile(
      join(chatContextRoot, "somic-artifacts.json"),
      JSON.stringify({ preferredPath: "scoped.html", previews: [{ path: "scoped.html", kind: "single" }] }),
      "utf-8",
    );
    const handler = createAgentArtifactDiscoveryHandler(
      new FakeAccessPool(session, { projectId, slug, initializedAt: new Date() }) as unknown as PgPool,
      new FakeStore(session) as unknown as AgentSessionStore,
    );

    const res = await handler(new Request("http://test"), session.id, authCtx());
    const json = (await res.json()) as { preferredPath: string };

    expect(json.preferredPath).toBe("scoped.html");
  });

  test("artifact discovery rejects a stale project workspace as a conflict instead of a server error", async () => {
    const session = await makeSessionWithFiles({});
    session.cwd_path = join(root, "projects", randomUUID());
    const handler = createAgentArtifactDiscoveryHandler(
      new FakeAccessPool(session, {
        projectId: randomUUID(),
        slug: "chat-a",
        initializedAt: new Date(),
      }) as unknown as PgPool,
      new FakeStore(session) as unknown as AgentSessionStore,
    );

    const response = await withErrorHandler((req) => handler(req, session.id, authCtx()))(
      new Request(`http://test/agent/sessions/${session.id}/artifacts/discover`),
    );

    expect(response.status).toBe(409);
    expect(await response.json()).toMatchObject({ code: "CONFLICT", statusCode: 409 });
  });

  test("interrupt aborts a registered controller without owning session status", async () => {
    const session = await makeSessionWithFiles({});
    const store = new FakeStore(session);
    const registry = createAgentInterruptRegistry();
    const controller = new AbortController();
    registry.register(session.id, controller);

    const handler = createAgentInterruptHandler(
      new FakeAccessPool(session) as unknown as PgPool,
      store as unknown as AgentSessionStore,
      registry,
      noStopPublisher,
    );
    const res = await handler(new Request("http://test", { method: "POST" }), session.id, authCtx());
    const json = (await res.json()) as { ok: boolean; interrupted: boolean; status: string };

    expect(json).toEqual({ ok: true, interrupted: true, status: "interrupted" });
    expect(controller.signal.aborted).toBe(true);
    expect(store.statusUpdates).toEqual([]);
    expect(store.finalizeCalls).toEqual([]);
    expect(store.appended).toEqual([]);
  });

  test("the Stop route is mounted as one authenticated POST that stops the session in its path", async () => {
    const session = await makeSessionWithFiles({});
    const registry = createAgentInterruptRegistry();
    const controller = new AbortController();
    registry.register(session.id, controller);
    const ctx = authCtx();
    const entries = createAgentInterruptRouteEntries({
      redis: noStopPublisher,
      pool: new FakeAccessPool(session) as unknown as PgPool,
      agentSessionStore: new FakeStore(session) as unknown as AgentSessionStore,
      agentInterruptRegistry: registry,
      withAuth: (handler) => (req) => handler(req, ctx),
    });
    expect(entries).toHaveLength(1);
    const [entry] = entries;
    if (!entry) throw new Error("expected the Stop route entry");
    expect(entry).toMatchObject({
      id: "agent.interrupt",
      method: "POST",
      path: "/agent/sessions/:sessionId(uuid)/interrupt",
      access: "auth",
    });

    const pathname = `/agent/sessions/${session.id}/interrupt`;
    const res = await entry.handler(new Request(`http://test${pathname}`, { method: "POST" }), {
      params: { sessionId: session.id },
      pathname,
    });
    expect(await res.json()).toEqual({ ok: true, interrupted: true, status: "interrupted" });
    expect(controller.signal.aborted).toBe(true);
    expect(
      createAgentInterruptRouteEntries({
        pool: {} as PgPool,
        redis: noStopPublisher,
        withAuth: () => async () => new Response(null),
      }),
    ).toEqual([]);
  });

  test("every Stop press is counted on the session before the turn is aborted", async () => {
    const session = await makeSessionWithFiles({});
    const store = new FakeStore(session);
    const registry = createAgentInterruptRegistry();
    const controller = new AbortController();
    controller.signal.addEventListener("abort", () => store.stopEvents.push("aborted"));
    registry.register(session.id, controller);
    const handler = createAgentInterruptHandler(
      new FakeAccessPool(session) as unknown as PgPool,
      store as unknown as AgentSessionStore,
      registry,
      noStopPublisher,
    );

    await handler(new Request("http://test", { method: "POST" }), session.id, authCtx());
    // A second press while the turn unwinds is counted too, so it cancels anything queued since the first.
    await handler(new Request("http://test", { method: "POST" }), session.id, authCtx());
    expect(store.stopEvents).toEqual(["recorded", "aborted", "recorded"]);
  });

  test("a Stop still aborts the turn when counting the press fails", async () => {
    const session = await makeSessionWithFiles({});
    const store = new FakeStore(session);
    store.failRecordStop = true;
    const registry = createAgentInterruptRegistry();
    const controller = new AbortController();
    registry.register(session.id, controller);
    const handler = createAgentInterruptHandler(
      new FakeAccessPool(session) as unknown as PgPool,
      store as unknown as AgentSessionStore,
      registry,
      noStopPublisher,
    );

    const res = await handler(new Request("http://test", { method: "POST" }), session.id, authCtx());
    expect(res.status).toBe(200);
    expect(controller.signal.aborted).toBe(true);
  });

  test("a Stop counted after a new message claimed the chat moves it to interrupted, not stuck queued", async () => {
    // Stop is pressed on a running turn. Before the press is counted, that turn
    // finishes on its own and a message from another tab claims the chat. The
    // worker skips that message because the count moved past its stamp and
    // writes no status, so the route's forced `interrupted` must apply here.
    const session = await makeSessionWithFiles({});
    session.status = "running";
    session.provider_options = { studio_turn_claim_nonce: "claim-old" };
    const store = new SnapshotCasStore(session);
    store.onRecordStop = () => {
      session.status = "queued";
      session.provider_options = { studio_turn_claim_nonce: "claim-new" };
    };
    const { bus, published } = fakeInterruptBus();
    const handler = createAgentInterruptHandler(
      new FakeAccessPool(session) as unknown as PgPool,
      store as unknown as AgentSessionStore,
      createAgentInterruptRegistry(),
      noStopPublisher,
      bus as unknown as ChatEventBus,
    );

    const res = await handler(new Request("http://test", { method: "POST" }), session.id, authCtx());

    expect(await res.json()).toEqual({ ok: true, interrupted: false, status: "interrupted" });
    expect((await store.getById(session.id))?.status).toBe("interrupted");
    expect(store.finalizeClaimNonces).toEqual(["claim-new"]);
    expect(published.map((env) => env.content)).toEqual([{ type: "lifecycle", status: "interrupted" }]);
  });

  test("interrupt on a dead terminal turn re-broadcasts the DB status without overwriting it", async () => {
    const session = await makeSessionWithFiles({});
    session.status = "idle"; // generator died silently; DB already finalized
    const store = new FakeStore(session);
    const registry = createAgentInterruptRegistry(); // no controller registered → dead turn
    const { bus, published } = fakeInterruptBus();

    const handler = createAgentInterruptHandler(
      new FakeAccessPool(session) as unknown as PgPool,
      store as unknown as AgentSessionStore,
      registry,
      noStopPublisher,
      bus as unknown as ChatEventBus,
    );
    const res = await handler(new Request("http://test", { method: "POST" }), session.id, authCtx());
    const json = (await res.json()) as { ok: boolean; interrupted: boolean; status: string };

    expect(json).toEqual({ ok: true, interrupted: false, status: "idle" });
    // resync only: never rewrite a terminal status, just re-emit it so a stuck client clears its spinner
    expect(store.statusUpdates).toEqual([]);
    expect(store.finalizeCalls).toEqual([]);
    expect(published).toHaveLength(1);
    expect(published[0]?.content).toMatchObject({ type: "lifecycle", status: "idle" });
    expect(store.appended).toHaveLength(1);
  });

  test("interrupt on an orphaned running turn forces interrupted + emits a terminal lifecycle", async () => {
    const session = await makeSessionWithFiles({});
    session.status = "running"; // worker died mid-turn; DB never finalized, no controller
    session.provider_options = { studio_turn_claim_nonce: "claim-a" };
    const store = new FakeStore(session);
    const userMessageId = randomUUID();
    store.appended.push({
      id: userMessageId,
      session_id: session.id,
      seq: 1,
      role: "user",
      message_type: "message",
      content: { type: "message", role: "user", text: "Keep working" },
      parent_id: null,
      subagent_id: null,
      created_at: new Date(),
    });
    const registry = createAgentInterruptRegistry();
    const { bus, published } = fakeInterruptBus();

    const handler = createAgentInterruptHandler(
      new FakeAccessPool(session) as unknown as PgPool,
      store as unknown as AgentSessionStore,
      registry,
      noStopPublisher,
      bus as unknown as ChatEventBus,
    );
    const res = await handler(new Request("http://test", { method: "POST" }), session.id, authCtx());
    const json = (await res.json()) as { ok: boolean; interrupted: boolean; status: string };

    expect(json).toEqual({ ok: true, interrupted: false, status: "interrupted" });
    expect(store.finalizeCalls).toEqual([{ taskId: session.task_id, status: "interrupted" }]);
    expect(store.finalizeClaimNonces).toEqual(["claim-a"]);
    expect(published).toHaveLength(1);
    expect(published[0]?.content).toMatchObject({ type: "lifecycle", status: "interrupted" });
    expect(published[0]?.parent_id).toBe(userMessageId);
    expect(store.appended).toHaveLength(2);
  });

  test("stale Stop CAS loss resyncs current status without publishing an unpersisted marker", async () => {
    const session = await makeSessionWithFiles({});
    session.status = "running";
    const store = new FakeStore(session);
    store.forceFinalizeFalse = true;
    const { bus, published } = fakeInterruptBus();
    const handler = createAgentInterruptHandler(
      new FakeAccessPool(session) as unknown as PgPool,
      store as unknown as AgentSessionStore,
      createAgentInterruptRegistry(),
      noStopPublisher,
      bus as unknown as ChatEventBus,
    );
    const res = await handler(new Request("http://test", { method: "POST" }), session.id, authCtx());
    expect(await res.json()).toEqual({ ok: true, interrupted: false, status: "running" });
    expect(store.finalizeCalls).toEqual([]);
    expect(store.appended).toEqual([]);
    expect(published).toEqual([]);
  });

  test("legacy fallback CAS loss does not append or publish an unpersisted marker", async () => {
    const session = await makeSessionWithFiles({});
    session.status = "running";
    const store = new FakeStore(session);
    store.forceFinalizeTaskFalse = true;
    Object.defineProperty(store, "finalizeWithTaskAndMessage", { value: undefined });
    const { bus, published } = fakeInterruptBus();
    const handler = createAgentInterruptHandler(
      new FakeAccessPool(session) as unknown as PgPool,
      store as unknown as AgentSessionStore,
      createAgentInterruptRegistry(),
      noStopPublisher,
      bus as unknown as ChatEventBus,
    );
    const res = await handler(new Request("http://test", { method: "POST" }), session.id, authCtx());
    expect(await res.json()).toEqual({ ok: true, interrupted: false, status: "running" });
    expect(store.finalizeCalls).toEqual([{ taskId: session.task_id, status: "interrupted" }]);
    expect(store.appended).toEqual([]);
    expect(published).toEqual([]);
  });

  test("interrupt during compaction preserves the claim without transcript or live-event mutation", async () => {
    const session = await makeSessionWithFiles({});
    session.status = "compacting";
    const store = new FakeStore(session);
    const claimToken = randomUUID();
    store.compactionClaimToken = claimToken;
    const registry = createAgentInterruptRegistry();
    const unrelatedController = new AbortController();
    registry.register(session.id, unrelatedController);
    const { bus, published } = fakeInterruptBus();
    const handler = createAgentInterruptHandler(
      new FakeAccessPool(session) as unknown as PgPool,
      store as unknown as AgentSessionStore,
      registry,
      noStopPublisher,
      bus as unknown as ChatEventBus,
    );

    const res = await handler(new Request("http://test", { method: "POST" }), session.id, authCtx());
    const json = (await res.json()) as { ok: boolean; interrupted: boolean; status: string };

    expect(json).toEqual({ ok: true, interrupted: false, status: "compacting" });
    expect(store.statusUpdates).toEqual([]);
    expect(store.finalizeCalls).toEqual([]);
    expect(store.compactionClaimToken).toBe(claimToken);
    expect(unrelatedController.signal.aborted).toBe(false);
    expect(store.appended).toEqual([]);
    expect(published).toEqual([]);
  });

  test("checkpoint create snapshots cwd and list returns persisted rows", async () => {
    const session = await makeSessionWithFiles({ "index.html": "<h1>Checkpoint</h1>" });
    const pool = new FakeCheckpointPool(session);
    const handler = createAgentCheckpointHandler(
      pool as unknown as PgPool,
      new FakeStore(session) as unknown as AgentSessionStore,
      {
        artifactsRoot: root,
      },
    );

    const createRes = await handler.create(
      new Request("http://test", { method: "POST", body: JSON.stringify({ note: "manual" }) }),
      session.id,
      authCtx(),
    );
    const created = (await createRes.json()) as { checkpointId: string };
    expect(pool.inserted).not.toBeNull();
    if (!pool.inserted) {
      throw new Error("expected checkpoint insert");
    }
    expect(created.checkpointId).toBe(pool.inserted.id);

    const listRes = await handler.list(new Request("http://test"), session.id, authCtx());
    const listed = (await listRes.json()) as { items: Array<{ id: string; preview_path: string | null }> };
    expect(listed.items[0]?.id).toBe(created.checkpointId);
    expect(pool.inserted?.preview_path).toBe("index.html");
  });
});

describe("decideInterruptOutcome", () => {
  test("a live abort defers to the worker's own finalization", () => {
    expect(decideInterruptOutcome({ aborted: true, dbStatus: "running" })).toEqual({ kind: "aborted" });
  });
  test("terminal DB status → resync only (never rewrite the result)", () => {
    for (const s of ["idle", "error", "interrupted", "archived"] as const) {
      expect(decideInterruptOutcome({ aborted: false, dbStatus: s })).toEqual({ kind: "resync", status: s });
    }
  });
  test("compacting DB status → preserve claim without a lifecycle mutation", () => {
    expect(decideInterruptOutcome({ aborted: false, dbStatus: "compacting" })).toEqual({
      kind: "preserve_claim",
      status: "compacting",
    });
    expect(decideInterruptOutcome({ aborted: true, dbStatus: "compacting" })).toEqual({
      kind: "preserve_claim",
      status: "compacting",
    });
  });
  test("orphaned live status → force interrupted", () => {
    for (const s of ["queued", "running", "awaiting_user"] as const) {
      expect(decideInterruptOutcome({ aborted: false, dbStatus: s })).toEqual({
        kind: "force_terminal",
        status: "interrupted",
      });
    }
  });
  test("missing session status → noop", () => {
    expect(decideInterruptOutcome({ aborted: false, dbStatus: null })).toEqual({ kind: "noop" });
  });
});

/** Stop's cross-worker publish; these tests run one worker, so nothing listens. */
const noStopPublisher = { publish: async () => 0 };

function authCtx(): AuthContext {
  return {
    userId: "user-1",
    email: "user@example.test",
    name: "User",
    userRole: "user",
    sessionToken: "token",
    teamId: "team-1",
    teamName: "Team",
    teamRole: "member",
  };
}

async function makeSessionWithFiles(files: Record<string, string>): Promise<AgentSession> {
  const taskId = randomUUID();
  const sessionId = randomUUID();
  const cwd = join(root, taskId);
  await mkdir(cwd, { recursive: true });
  for (const [path, content] of Object.entries(files)) {
    const abs = join(cwd, path);
    await mkdir(dirname(abs), { recursive: true });
    await writeFile(abs, content, "utf-8");
  }
  return {
    id: sessionId,
    task_id: taskId,
    provider: "claude",
    provider_session_id: null,
    provider_options: {},
    cwd_path: cwd,
    status: "idle",
    created_at: new Date(),
    updated_at: new Date(),
    last_message_at: null,
    failure_count: 0,
    turn_count: 0,
    codex_usage_cumulative: null,
  };
}

class FakeAccessPool {
  constructor(
    private readonly session: AgentSession,
    private readonly context?: { projectId: string; slug: string; initializedAt: Date },
  ) {}
  async query<T>(sql: string, params: unknown[]): Promise<{ rows: T[]; rowCount: number }> {
    if (sql.includes("FROM agent_sessions")) {
      const rows =
        params[0] === this.session.id ? ([{ created_by: "user-1", team_id: "team-1" }] as unknown as T[]) : [];
      return { rows, rowCount: rows.length };
    }
    if (sql.includes("FROM tasks t") && sql.includes("task_chat_contexts")) {
      const rows =
        params[0] === this.session.task_id
          ? ([
              {
                project_id: this.context?.projectId ?? null,
                slug: this.context?.slug ?? null,
                initialized_at: this.context?.initializedAt ?? null,
              },
            ] as unknown as T[])
          : [];
      return { rows, rowCount: rows.length };
    }
    return { rows: [], rowCount: 0 };
  }
}

class FakeStore {
  statusUpdates: string[] = [];
  finalizeCalls: Array<{ taskId: string; status: string }> = [];
  finalizeClaimNonces: Array<string | null | undefined> = [];
  appended: AgentEventEnvelope[] = [];
  compactionClaimToken: string | null = null;
  forceFinalizeFalse = false;
  forceFinalizeTaskFalse = false;
  /** Order of Stop counts and controller aborts, to prove the count lands first. */
  stopEvents: string[] = [];
  failRecordStop = false;
  constructor(private readonly session: AgentSession) {}
  async recordStop(_id: string): Promise<void> {
    if (this.failRecordStop) throw new Error("db down");
    this.stopEvents.push("recorded");
  }
  async getById(id: string): Promise<AgentSession | null> {
    return id === this.session.id ? this.session : null;
  }
  async setStatus(_id: string, status: string): Promise<void> {
    this.statusUpdates.push(status);
  }
  async finalizeWithTask(_id: string, taskId: string, status: string): Promise<{ flipped: boolean }> {
    this.finalizeCalls.push({ taskId, status });
    return { flipped: !this.forceFinalizeTaskFalse };
  }
  async finalizeWithTaskAndMessage(
    _id: string,
    taskId: string,
    status: string,
    lifecycle: AgentEventEnvelope,
    opts?: { expectedClaimNonce?: string | null },
  ): Promise<{ flipped: boolean; envelope: AgentEventEnvelope }> {
    this.finalizeClaimNonces.push(opts?.expectedClaimNonce);
    if (this.forceFinalizeFalse) return { flipped: false, envelope: lifecycle };
    this.finalizeCalls.push({ taskId, status });
    const parentId = [...this.appended]
      .reverse()
      .find((message) => message.role === "user" && message.message_type === "message")?.id;
    const persisted = { ...lifecycle, seq: (await this.latestSeq()) + 1, parent_id: parentId ?? null };
    this.appended.push(persisted);
    return { flipped: true, envelope: persisted };
  }
  async latestSeq(): Promise<number> {
    return this.appended.reduce((acc, e) => Math.max(acc, e.seq), 0);
  }
  async appendMessage(env: AgentEventEnvelope): Promise<void> {
    this.appended.push(env);
  }
  async loadMessages(): Promise<AgentEventEnvelope[]> {
    return this.appended.slice();
  }
}

/**
 * A store whose reads are snapshots and whose finalize is a compare-and-set on
 * the live row's status and turn claim, like the Postgres store.
 */
class SnapshotCasStore extends FakeStore {
  onRecordStop: (() => void) | null = null;
  constructor(private readonly live: AgentSession) {
    super(live);
  }
  override async recordStop(id: string): Promise<void> {
    this.onRecordStop?.();
    await super.recordStop(id);
  }
  override async getById(id: string): Promise<AgentSession | null> {
    return id === this.live.id ? { ...this.live, provider_options: { ...this.live.provider_options } } : null;
  }
  override async finalizeWithTaskAndMessage(
    id: string,
    taskId: string,
    status: string,
    lifecycle: AgentEventEnvelope,
    opts?: { expectedStatus?: string; expectedClaimNonce?: string | null },
  ): Promise<{ flipped: boolean; envelope: AgentEventEnvelope }> {
    const claim = this.live.provider_options?.studio_turn_claim_nonce ?? null;
    if (this.live.status !== opts?.expectedStatus || claim !== opts?.expectedClaimNonce) {
      this.finalizeClaimNonces.push(opts?.expectedClaimNonce);
      return { flipped: false, envelope: lifecycle };
    }
    this.live.status = status as AgentSession["status"];
    return super.finalizeWithTaskAndMessage(id, taskId, status, lifecycle, opts);
  }
}

function fakeInterruptBus() {
  const published: AgentEventEnvelope[] = [];
  return {
    published,
    bus: {
      publish(env: AgentEventEnvelope) {
        published.push(env);
      },
      subscribe() {
        return () => {};
      },
      subscriberCount() {
        return 0;
      },
      publishSide() {},
      subscribeSide() {
        return () => {};
      },
      shutdown() {},
    },
  };
}

class FakeCheckpointPool {
  constructor(private readonly session: AgentSession) {}
  inserted: {
    id: string;
    task_id: string;
    session_id: string;
    parent_checkpoint_id: string | null;
    cwd_snapshot_path: string;
    preview_path: string | null;
    triggered_by: "user";
    note: string | null;
    created_at: Date;
  } | null = null;

  async query<T>(sql: string, params: unknown[]): Promise<{ rows: T[]; rowCount: number }> {
    if (sql.includes("FROM agent_sessions")) {
      const rows =
        params[0] === this.session.id ? ([{ created_by: "user-1", team_id: "team-1" }] as unknown as T[]) : [];
      return { rows, rowCount: rows.length };
    }
    if (sql.includes("SELECT id FROM checkpoints")) return { rows: [], rowCount: 0 };
    if (sql.includes("INSERT INTO checkpoints")) {
      this.inserted = {
        id: params[0] as string,
        task_id: params[1] as string,
        session_id: params[2] as string,
        parent_checkpoint_id: params[3] as string | null,
        cwd_snapshot_path: params[4] as string,
        preview_path: params[5] as string | null,
        triggered_by: "user",
        note: params[7] as string | null,
        created_at: new Date(),
      };
      return { rows: [this.inserted as T], rowCount: 1 };
    }
    if (sql.includes("FROM checkpoints") && this.inserted) return { rows: [this.inserted as T], rowCount: 1 };
    return { rows: [], rowCount: 0 };
  }
}
