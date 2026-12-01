/**
 * GET /agent/sessions/:id/events — SSE handler tests.
 *
 * Covers:
 *   * Validation (400 on non-UUID via thrown error).
 *   * 404 NotFoundError when session is missing.
 *   * Replay from store sends `id: <seq>\ndata: <JSON>\n\n` per envelope,
 *     then marks the replay/live boundary with `event: replay_complete`.
 *   * Live pub: events published AFTER subscribe land in the stream.
 *   * Last-Event-ID skips replayed envelopes ≤ the watermark.
 *   * Dedup: an event delivered via both replay AND bus is sent once
 *     (bus events with seq ≤ maxReplaySeq are suppressed).
 */

import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, jest, spyOn, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { overrideLogLevelForTest } from "@/shared/logger.ts";
import { getTestPool, isDbReachable, type PgPool } from "../../../__tests__/setup.ts";
import { createChatEventBus } from "../../../agent/chat-event-bus.ts";
import { type AgentSessionStore, createAgentSessionStore } from "../../../agent/session.ts";
import { NotFoundError, ValidationError } from "../../../shared/index.ts";
import { AGENT_SESSION_KEEPALIVE_EVENT, type AgentEventEnvelope } from "../../../shared/types/events.ts";
import { SSE_ACCESS_RECHECK_INTERVAL_MS } from "../../sse-access-revalidation.ts";
import { UserSseConnectionRegistry } from "../../user-sse-connection-registry.ts";
import {
  AGENT_SSE_KEEPALIVE_INTERVAL_MS,
  AGENT_SSE_REPLAY_BUFFER_MAX_BYTES,
  AGENT_SSE_REPLAY_LOG_MESSAGE,
  agentSseReplayLogFields,
  createAgentEventsSseHandler,
} from "../agent-events-sse.ts";

const DB_AVAILABLE = await isDbReachable();

async function seedSession(pool: PgPool): Promise<{ sessionId: string; taskId: string }> {
  const teamId = randomUUID();
  const userId = randomUUID();
  const taskId = randomUUID();
  await pool.query(`INSERT INTO teams (id, name, slug) VALUES ($1, 'sse', $2)`, [teamId, `sse-${teamId}`]);
  await pool.query(`INSERT INTO users (id, email, password_hash, name, team_id) VALUES ($1, $2, 'x', 'sse', $3)`, [
    userId,
    `sse-${userId}@test.local`,
    teamId,
  ]);
  await pool.query(`INSERT INTO tasks (id, title, team_id, created_by) VALUES ($1, 'sse', $2, $3)`, [
    taskId,
    teamId,
    userId,
  ]);
  const store = createAgentSessionStore(pool);
  const session = await store.getOrCreate({ taskId, provider: "claude", cwdPath: "/tmp/sse" });
  return { sessionId: session.id, taskId };
}

function env(sessionId: string, seq: number, text: string): AgentEventEnvelope {
  return {
    id: randomUUID(),
    session_id: sessionId,
    seq,
    role: "assistant",
    message_type: "message",
    content: { type: "message", role: "assistant", text },
    parent_id: null,
    subagent_id: null,
    created_at: new Date(),
  };
}

function errorEnv(sessionId: string, seq: number, message: string): AgentEventEnvelope {
  return {
    id: randomUUID(),
    session_id: sessionId,
    seq,
    role: "system",
    message_type: "error",
    content: { type: "error", message, recoverable: true },
    parent_id: null,
    subagent_id: null,
    created_at: new Date(),
  };
}

function fakeStore(
  sessionId: string,
  loadMessages: AgentSessionStore["loadMessages"],
  replayCeiling = 0,
): AgentSessionStore {
  const now = new Date();
  return {
    async getOrCreate() {
      throw new Error("not used");
    },
    async getById(id) {
      if (id !== sessionId) return null;
      return {
        id: sessionId,
        task_id: randomUUID(),
        provider: "claude",
        provider_session_id: null,
        provider_options: {},
        cwd_path: "/tmp/sse",
        status: "idle",
        created_at: now,
        updated_at: now,
        last_message_at: null,
        failure_count: 0,
        turn_count: 0,
        codex_usage_cumulative: null,
      };
    },
    async getByTask() {
      throw new Error("not used");
    },
    async setStatus() {
      throw new Error("not used");
    },
    async updateProviderSessionId() {
      throw new Error("not used");
    },
    async updateRuntimeCapabilityPromptDigest() {
      throw new Error("not used");
    },
    async updateCodexUsageCumulative() {
      throw new Error("not used");
    },
    async appendMessage() {
      throw new Error("not used");
    },
    async updateLifecycleTiming() {
      throw new Error("not used");
    },
    loadMessages,
    async latestSeq() {
      return replayCeiling;
    },
    async recordTurnOutcome() {
      throw new Error("not used");
    },
  };
}

function pageRows(rows: AgentEventEnvelope[]): AgentSessionStore["loadMessages"] {
  return async (_sessionId, afterSeq = 0, limit) =>
    rows.filter((row) => row.seq > afterSeq).slice(0, limit ?? Number.POSITIVE_INFINITY);
}

async function readBody(res: Response, _target: number, timeoutMs = 2000): Promise<string> {
  // Read until the stream has been quiet for ~150ms (replay finished and
  // keepalive timer is still 10s away). Cap with timeoutMs.
  const reader = res.body?.getReader();
  if (!reader) return "";
  const dec = new TextDecoder();
  let acc = "";
  const start = Date.now();
  let lastByteAt = Date.now();
  while (Date.now() - start < timeoutMs) {
    const tick = Promise.race([
      reader.read(),
      new Promise<{ value?: Uint8Array; done?: boolean; quiet?: true }>((r) =>
        setTimeout(() => r({ quiet: true }), 100),
      ),
    ]);
    const r = (await tick) as { value?: Uint8Array; done?: boolean; quiet?: true };
    if (r.done) break;
    if (r.quiet) {
      if (Date.now() - lastByteAt > 150) break;
      continue;
    }
    if (r.value) {
      acc += dec.decode(r.value, { stream: true });
      lastByteAt = Date.now();
    }
  }
  try {
    reader.releaseLock();
  } catch {
    /* ignore */
  }
  return acc;
}

function ssePackets(body: string): Array<{ event: string | null; id: string | null; data: unknown }> {
  const packets: Array<{ event: string | null; id: string | null; data: unknown }> = [];
  for (const block of body.split("\n\n")) {
    const lines = block.split("\n");
    let event: string | null = null;
    let id: string | null = null;
    let data: string | null = null;
    for (const line of lines) {
      if (line.startsWith("event: ")) event = line.slice(7);
      else if (line.startsWith("id: ")) id = line.slice(4);
      else if (line.startsWith("data: ")) data = line.slice(6);
    }
    if (data !== null) packets.push({ event, id, data: JSON.parse(data) });
  }
  return packets;
}

describe("agent SSE replay size log", () => {
  let restoreLogLevel: () => void;
  beforeEach(() => {
    restoreLogLevel = overrideLogLevelForTest("info");
  });
  afterEach(() => restoreLogLevel());

  test("carries scalar size fields and how far the resume point sat behind the head", () => {
    expect(
      agentSseReplayLogFields("s-1", {
        afterSeq: 4_950,
        headSeq: 5_030,
        rows: 80,
        bytes: 51_234,
        durationMs: 41.6,
        completed: true,
      }),
    ).toEqual({
      session_id: "s-1",
      after_seq: 4_950,
      head_seq: 5_030,
      rows_behind_head: 80,
      replay_rows: 80,
      replay_bytes: 51_234,
      replay_ms: 42,
      completed: true,
    });
    expect(
      agentSseReplayLogFields("s-1", { afterSeq: 9, headSeq: 3, rows: 0, bytes: 0, durationMs: 0, completed: true })
        .rows_behind_head,
    ).toBe(0);
  });

  test("logs one line per stream with the rows and bytes it replayed", async () => {
    const sessionId = randomUUID();
    const rows = [1, 2, 3, 4, 5].map((seq) => env(sessionId, seq, `m${seq}`));
    const store = fakeStore(sessionId, pageRows(rows), 5);
    const lines: string[] = [];
    const stdout = spyOn(process.stdout, "write").mockImplementation((chunk: string | Uint8Array) => {
      lines.push(String(chunk));
      return true;
    });
    let body: string;
    try {
      const res = await createAgentEventsSseHandler(store, createChatEventBus())(
        new Request("http://test/x", { headers: { "Last-Event-ID": "2" } }),
        sessionId,
      );
      body = await readBody(res, 3);
    } finally {
      stdout.mockRestore();
    }
    const replayed = body.slice("retry: 3000\n\n".length, body.indexOf("event: replay_complete"));
    const logged = lines
      .map((line) => JSON.parse(line) as Record<string, unknown>)
      .filter((entry) => entry.msg === AGENT_SSE_REPLAY_LOG_MESSAGE);

    expect(logged).toHaveLength(1);
    expect(logged[0]).toMatchObject({
      session_id: sessionId,
      after_seq: 2,
      head_seq: 5,
      rows_behind_head: 3,
      replay_rows: 3,
      replay_bytes: Buffer.byteLength(replayed),
      completed: true,
    });
  });
});

describe("GET /agent/sessions/:id/events replay boundary", () => {
  test("closes the response immediately when account admission disconnects the user", async () => {
    const sessionId = randomUUID();
    const bus = createChatEventBus();
    const userConnections = new UserSseConnectionRegistry();
    const handler = createAgentEventsSseHandler(
      fakeStore(sessionId, async () => []),
      bus,
      userConnections,
    );
    const res = await handler(new Request("http://test/x"), sessionId, "user-1");
    const reader = res.body?.getReader();
    expect(reader).toBeDefined();
    if (!reader) throw new Error("expected agent event response body");
    expect((await reader.read()).done).toBe(false);

    userConnections.disconnectUser("user-1");

    let closed = false;
    for (let readCount = 0; readCount < 3; readCount += 1) {
      if ((await reader.read()).done) {
        closed = true;
        break;
      }
    }
    expect(closed).toBe(true);
  });

  test("stops delivering chat events once the viewer loses access to the chat", async () => {
    jest.useFakeTimers();
    try {
      const sessionId = randomUUID();
      const bus = createChatEventBus();
      let allowed = true;
      const handler = createAgentEventsSseHandler(
        fakeStore(sessionId, async () => []),
        bus,
      );
      const res = await handler(new Request("http://test/x"), sessionId, "user-1", async () => allowed);
      const reader = res.body!.getReader();
      const dec = new TextDecoder();
      async function readUntil(text: string): Promise<{ body: string; done: boolean }> {
        let body = "";
        for (let i = 0; i < 20; i += 1) {
          const chunk = await reader.read();
          if (chunk.done) return { body, done: true };
          body += dec.decode(chunk.value);
          if (body.includes(text)) break;
        }
        return { body, done: false };
      }
      await readUntil("replay_complete");

      jest.advanceTimersByTime(SSE_ACCESS_RECHECK_INTERVAL_MS);
      for (let i = 0; i < 10; i += 1) await Promise.resolve();
      bus.publish(env(sessionId, 1, "still a collaborator"));
      expect((await readUntil("still a collaborator")).body).toContain("still a collaborator");

      allowed = false;
      jest.advanceTimersByTime(SSE_ACCESS_RECHECK_INTERVAL_MS);
      for (let i = 0; i < 10; i += 1) await Promise.resolve();
      bus.publish(env(sessionId, 2, "after removal"));
      const { body: tail, done } = await readUntil("after removal");
      expect(done).toBe(true);
      expect(tail).not.toContain("after removal");
    } finally {
      jest.useRealTimers();
    }
  });

  test("marks the live event stream as identity encoded so Caddy cannot buffer gzip chunks", async () => {
    const sessionId = randomUUID();
    const handler = createAgentEventsSseHandler(
      fakeStore(sessionId, async () => []),
      createChatEventBus(),
    );
    const res = await handler(new Request("http://test/x"), sessionId);

    expect(res.headers.get("Content-Encoding")).toBe("identity");
    await readBody(res, 100);
  });

  test("sends a keepalive the browser can see, without moving its resume point", async () => {
    jest.useFakeTimers();
    try {
      const sessionId = randomUUID();
      const handler = createAgentEventsSseHandler(
        fakeStore(sessionId, async () => []),
        createChatEventBus(),
      );
      const controller = new AbortController();
      const res = await handler(new Request("http://test/x", { signal: controller.signal }), sessionId);
      const reader = res.body?.getReader();
      if (!reader) throw new Error("response has no body");
      const dec = new TextDecoder();
      const keepalive = `event: ${AGENT_SESSION_KEEPALIVE_EVENT}\ndata: {}\n\n`;
      let body = "";
      for (let read = 0; read < 10 && !body.endsWith(keepalive); read += 1) {
        const chunk = await reader.read();
        if (chunk.done) break;
        body += dec.decode(chunk.value);
      }
      expect(body.endsWith(keepalive)).toBe(true);
      // The first keepalive follows replay at once, so a stream stranded right
      // after opening is already detectable.
      expect(body.indexOf(keepalive)).toBeGreaterThan(body.indexOf("replay_complete"));

      jest.advanceTimersByTime(AGENT_SSE_KEEPALIVE_INTERVAL_MS);
      const tick = dec.decode((await reader.read()).value);

      // A comment line (`:keepalive`) never reaches EventSource listeners; a
      // named event does. No `id:` line, so Last-Event-ID stays on the last seq.
      expect(tick).toBe(keepalive);
      controller.abort();
    } finally {
      jest.useRealTimers();
    }
  });

  test("emits replay_complete after persisted history and before buffered live envelopes", async () => {
    const sessionId = randomUUID();
    const bus = createChatEventBus();
    const replayed = env(sessionId, 1, "replayed");
    const live = env(sessionId, 2, "live");
    const store = fakeStore(
      sessionId,
      async () => {
        bus.publish(live);
        return [replayed];
      },
      1,
    );

    const handler = createAgentEventsSseHandler(store, bus);
    const res = await handler(new Request("http://test/x"), sessionId);
    const body = await readBody(res, 200);
    const packets = ssePackets(body);

    expect(packets.map((p) => p.event ?? p.id)).toEqual(["1", "replay_complete", "2", AGENT_SESSION_KEEPALIVE_EVENT]);
    expect(packets[1]?.data).toEqual({ after_seq: 1 });
  });

  test("reads history only after the cross-worker subscription is live", async () => {
    const sessionId = randomUUID();
    const local = createChatEventBus();
    const order: string[] = [];
    let markSubscribed!: () => void;
    const subscribed = new Promise<void>((resolve) => {
      markSubscribed = resolve;
    });
    // Stands in for the Redis-backed bus: SUBSCRIBE is acknowledged a moment later.
    const bus = {
      ...local,
      whenSubscribed: async () => {
        order.push("awaiting-subscribe");
        await subscribed;
        order.push("subscribed");
      },
    };
    const store = fakeStore(
      sessionId,
      async () => {
        order.push("replay");
        return [env(sessionId, 1, "replayed")];
      },
      1,
    );

    const handler = createAgentEventsSseHandler(store, bus);
    const res = await handler(new Request("http://test/x"), sessionId);
    const bodyPromise = readBody(res, 200);
    await Bun.sleep(20);
    expect(order).toEqual(["awaiting-subscribe"]);
    markSubscribed();
    const packets = ssePackets(await bodyPromise);

    expect(order).toEqual(["awaiting-subscribe", "subscribed", "replay"]);
    expect(packets.map((p) => p.event ?? p.id)).toEqual(["1", "replay_complete", AGENT_SESSION_KEEPALIVE_EVENT]);
  });

  test("sanitizes replayed and live error copy at the public SSE boundary without mutating internal envelopes", async () => {
    const sessionId = randomUUID();
    const bus = createChatEventBus();
    const replayed = errorEnv(sessionId, 1, "Authorization: Bearer replay-secret");
    const live = errorEnv(sessionId, 2, "429 from https://provider.test?token=live-secret");
    const store = fakeStore(
      sessionId,
      async () => {
        bus.publish(live);
        return [replayed];
      },
      1,
    );

    const handler = createAgentEventsSseHandler(store, bus);
    const res = await handler(new Request("http://test/x"), sessionId);
    const packets = ssePackets(await readBody(res, 200));

    expect(packets[0]?.data).toMatchObject({
      content: { type: "error", message: "The agent turn failed. Please retry.", recoverable: true },
    });
    expect(packets[2]?.data).toMatchObject({
      content: { type: "error", message: "The provider rate limit was reached. Please retry.", recoverable: true },
    });
    expect(JSON.stringify(packets)).not.toContain("replay-secret");
    expect(JSON.stringify(packets)).not.toContain("live-secret");
    expect(replayed.content).toMatchObject({ message: "Authorization: Bearer replay-secret" });
    expect(live.content).toMatchObject({ message: "429 from https://provider.test?token=live-secret" });
  });

  test("resumes replay from the after_seq query param when Last-Event-ID is absent", async () => {
    const sessionId = randomUUID();
    const bus = createChatEventBus();
    let seenAfterSeq: number | undefined;
    const store = fakeStore(
      sessionId,
      async (_id, afterSeq) => {
        seenAfterSeq = afterSeq;
        return [];
      },
      8,
    );

    const handler = createAgentEventsSseHandler(store, bus);
    const res = await handler(new Request(`http://test/x?after_seq=7`), sessionId);
    await readBody(res, 200);

    expect(seenAfterSeq).toBe(7);
  });

  test("Last-Event-ID header wins over the after_seq query param", async () => {
    const sessionId = randomUUID();
    const bus = createChatEventBus();
    let seenAfterSeq: number | undefined;
    const store = fakeStore(
      sessionId,
      async (_id, afterSeq) => {
        seenAfterSeq = afterSeq;
        return [];
      },
      10,
    );

    const handler = createAgentEventsSseHandler(store, bus);
    const res = await handler(
      new Request(`http://test/x?after_seq=2`, { headers: { "Last-Event-ID": "9" } }),
      sessionId,
    );
    await readBody(res, 200);

    expect(seenAfterSeq).toBe(9);
  });

  test("ignores a malformed after_seq query param and replays from 0", async () => {
    const sessionId = randomUUID();
    const bus = createChatEventBus();
    let seenAfterSeq: number | undefined;
    const store = fakeStore(
      sessionId,
      async (_id, afterSeq) => {
        seenAfterSeq = afterSeq;
        return [];
      },
      1,
    );

    const handler = createAgentEventsSseHandler(store, bus);
    const res = await handler(new Request(`http://test/x?after_seq=not-a-number`), sessionId);
    await readBody(res, 200);

    expect(seenAfterSeq).toBe(0);
  });

  test("replays 1,001 rows in two ordered pages without duplicates", async () => {
    const sessionId = randomUUID();
    const rows = Array.from({ length: 1_001 }, (_, index) => env(sessionId, index + 6, `m${index + 6}`));
    const calls: Array<{ afterSeq: number | undefined; limit: number | undefined }> = [];
    const loadPage = pageRows(rows);
    const store = fakeStore(
      sessionId,
      async (id, afterSeq, limit) => {
        calls.push({ afterSeq, limit });
        return loadPage(id, afterSeq, limit);
      },
      1_006,
    );

    const res = await createAgentEventsSseHandler(store, createChatEventBus())(
      new Request("http://test/x", { headers: { "Last-Event-ID": "5" } }),
      sessionId,
    );
    const packets = ssePackets(await readBody(res, 2_000));
    const replayed = packets.filter((packet) => packet.id !== null);

    expect(replayed.map((packet) => Number(packet.id))).toEqual(rows.map((row) => row.seq));
    expect(new Set(replayed.map((packet) => packet.id)).size).toBe(1_001);
    expect(packets.find((packet) => packet.event === "replay_complete")?.data).toEqual({ after_seq: 1_006 });
    expect(calls).toEqual([
      { afterSeq: 5, limit: 1_000 },
      { afterSeq: 1_005, limit: 1_000 },
    ]);
  });

  test("stops at the replay ceiling without a trailing page when exactly 1,000 rows are behind", async () => {
    const sessionId = randomUUID();
    const rows = Array.from({ length: 1_000 }, (_, index) => env(sessionId, index + 7, `m${index + 7}`));
    const calls: Array<{ afterSeq: number | undefined; limit: number | undefined }> = [];
    const loadPage = pageRows(rows);
    const store = fakeStore(
      sessionId,
      async (id, afterSeq, limit) => {
        calls.push({ afterSeq, limit });
        return loadPage(id, afterSeq, limit);
      },
      1_006,
    );

    const res = await createAgentEventsSseHandler(store, createChatEventBus())(
      new Request("http://test/x", { headers: { "Last-Event-ID": "6" } }),
      sessionId,
    );
    const replayed = ssePackets(await readBody(res, 2_000)).filter((packet) => packet.id !== null);

    expect(replayed.map((packet) => Number(packet.id))).toEqual(rows.map((row) => row.seq));
    expect(calls).toEqual([{ afterSeq: 6, limit: 1_000 }]);
  });

  test("delivers a row above the replay ceiling once as live after replay_complete", async () => {
    const sessionId = randomUUID();
    const bus = createChatEventBus();
    const rows = Array.from({ length: 1_000 }, (_, index) => env(sessionId, index + 1, `m${index + 1}`));
    const persistedAfterPageOne = env(sessionId, 1_001, "persisted during replay");
    let calls = 0;
    const store = fakeStore(
      sessionId,
      async (id, afterSeq, limit) => {
        calls += 1;
        if (calls === 1) {
          rows.push(persistedAfterPageOne);
          bus.publish(persistedAfterPageOne);
        }
        return pageRows(rows)(id, afterSeq, limit);
      },
      1_000,
    );

    const res = await createAgentEventsSseHandler(store, bus)(new Request("http://test/x"), sessionId);
    const packets = ssePackets(await readBody(res, 2_000));
    const ids = packets.map((packet) => packet.id).filter((id): id is string => id !== null);
    const boundary = packets.findIndex((packet) => packet.event === "replay_complete");

    expect(calls).toBe(1);
    expect(ids.filter((id) => id === "1001")).toHaveLength(1);
    expect(packets.findIndex((packet) => packet.id === "1001")).toBeGreaterThan(boundary);
  });

  test("drops a late live copy of a replayed row after replay_complete", async () => {
    const sessionId = randomUUID();
    const bus = createChatEventBus();
    const rows = [1, 2, 3].map((seq) => env(sessionId, seq, `m${seq}`));
    const res = await createAgentEventsSseHandler(fakeStore(sessionId, pageRows(rows), 3), bus)(
      new Request("http://test/x"),
      sessionId,
    );
    const reader = res.body?.getReader();
    if (!reader) throw new Error("response has no body");
    const dec = new TextDecoder();
    let acc = "";
    while (!acc.includes("event: replay_complete")) {
      const r = await reader.read();
      if (r.done) break;
      acc += dec.decode(r.value, { stream: true });
    }

    bus.publish({
      ...(rows[1] as AgentEventEnvelope),
      content: { type: "message", role: "assistant", text: "late copy" },
    });
    bus.publish(env(sessionId, 4, "new"));
    while (!acc.includes(`"seq":4`)) {
      const r = await reader.read();
      if (r.done) break;
      acc += dec.decode(r.value, { stream: true });
    }
    await reader.cancel();

    const ids = ssePackets(acc)
      .map((packet) => packet.id)
      .filter((id): id is string => id !== null);
    expect(ids).toEqual(["1", "2", "3", "4"]);
  });

  test("delivers a new row at a replayed seq after a reset rewound the session", async () => {
    const sessionId = randomUUID();
    const bus = createChatEventBus();
    const rows = [1, 2, 3].map((seq) => env(sessionId, seq, `m${seq}`));
    const res = await createAgentEventsSseHandler(fakeStore(sessionId, pageRows(rows), 3), bus)(
      new Request("http://test/x?after_seq=0"),
      sessionId,
    );
    const reader = res.body?.getReader();
    if (!reader) throw new Error("response has no body");
    const dec = new TextDecoder();
    let acc = "";
    while (!acc.includes("event: replay_complete")) {
      const r = await reader.read();
      if (r.done) break;
      acc += dec.decode(r.value, { stream: true });
    }

    // Reset to seq 1 deleted rows 2-3; the next turn writes seq 2 again.
    bus.publish(env(sessionId, 2, "after reset"));
    while (!acc.includes("after reset")) {
      const r = await reader.read();
      if (r.done) break;
      acc += dec.decode(r.value, { stream: true });
    }
    await reader.cancel();

    expect(acc).toContain("after reset");
  });

  test("deduplicates buffered live envelopes against later replay pages", async () => {
    const sessionId = randomUUID();
    const bus = createChatEventBus();
    const rows = Array.from({ length: 1_001 }, (_, index) => env(sessionId, index + 6, `m${index + 6}`));
    const coveredByReplay = rows.at(-1);
    if (!coveredByReplay) throw new Error("expected a replay row");
    const newer = env(sessionId, 1_007, "newer live");
    const loadPage = pageRows(rows);
    let calls = 0;
    const store = fakeStore(
      sessionId,
      async (id, afterSeq, limit) => {
        calls += 1;
        if (calls === 2) {
          bus.publish(coveredByReplay);
          bus.publish(newer);
        }
        return loadPage(id, afterSeq, limit);
      },
      1_006,
    );

    const res = await createAgentEventsSseHandler(store, bus)(
      new Request("http://test/x", { headers: { "Last-Event-ID": "5" } }),
      sessionId,
    );
    const packets = ssePackets(await readBody(res, 2_000));
    const ids = packets.map((packet) => packet.id).filter((id): id is string => id !== null);
    const boundary = packets.findIndex((packet) => packet.event === "replay_complete");

    expect(ids.filter((id) => id === "1006")).toHaveLength(1);
    expect(ids.filter((id) => id === "1007")).toHaveLength(1);
    expect(packets.findIndex((packet) => packet.id === "1007")).toBeGreaterThan(boundary);
  });

  test("flushes a new row buffered at a replayed seq when a reset lands during replay", async () => {
    const sessionId = randomUUID();
    const bus = createChatEventBus();
    const rows = [1, 2, 3].map((seq) => env(sessionId, seq, `m${seq}`));
    const loadPage = pageRows(rows);
    const store = fakeStore(
      sessionId,
      async (id, afterSeq, limit) => {
        const page = await loadPage(id, afterSeq, limit);
        // Reset to seq 1 lands while this page is read; the next turn writes seq 2 again.
        bus.publish(env(sessionId, 2, "after reset"));
        bus.publish(rows[2] as AgentEventEnvelope);
        return page;
      },
      3,
    );

    const res = await createAgentEventsSseHandler(store, bus)(new Request("http://test/x"), sessionId);
    const body = await readBody(res, 2_000);

    expect(body).toContain("after reset");
    expect(ssePackets(body).filter((packet) => packet.id === "3")).toHaveLength(1);
  });

  test("closes after a page-two replay error without completing replay or flushing buffered live rows", async () => {
    const sessionId = randomUUID();
    const bus = createChatEventBus();
    const rows = Array.from({ length: 1_000 }, (_, index) => env(sessionId, index + 1, `m${index + 1}`));
    const buffered = env(sessionId, 1_001, "buffered live");
    const loadPage = pageRows(rows);
    let calls = 0;
    const store = fakeStore(
      sessionId,
      async (id, afterSeq, limit) => {
        calls += 1;
        if (calls === 2) {
          bus.publish(buffered);
          throw new Error("page two failed");
        }
        return loadPage(id, afterSeq, limit);
      },
      1_001,
    );

    const res = await createAgentEventsSseHandler(store, bus)(new Request("http://test/x"), sessionId);
    const packets = ssePackets(await res.text());

    expect(calls).toBe(2);
    expect(packets.filter((packet) => packet.id !== null).map((packet) => Number(packet.id))).toEqual(
      rows.map((row) => row.seq),
    );
    expect(packets.some((packet) => packet.event === "replay_complete")).toBe(false);
    expect(packets.some((packet) => packet.id === String(buffered.seq))).toBe(false);
  });

  test("closes after a page-one replay error without completing replay", async () => {
    const sessionId = randomUUID();
    const store = fakeStore(
      sessionId,
      async () => {
        throw new Error("page one failed");
      },
      1,
    );

    const res = await createAgentEventsSseHandler(store, createChatEventBus())(new Request("http://test/x"), sessionId);
    const packets = ssePackets(await res.text());

    expect(packets).toEqual([]);
  });

  test("does not load page two while the consumer leaves a full byte queue unread", async () => {
    const sessionId = randomUUID();
    const rows = Array.from({ length: 1_001 }, (_, index) => env(sessionId, index + 1, "x".repeat(2_048)));
    const loadPage = pageRows(rows);
    let calls = 0;
    let firstPageLoaded!: () => void;
    const firstPage = new Promise<void>((resolve) => {
      firstPageLoaded = resolve;
    });
    const store = fakeStore(
      sessionId,
      async (id, afterSeq, limit) => {
        calls += 1;
        const page = await loadPage(id, afterSeq, limit);
        if (calls === 1) firstPageLoaded();
        return page;
      },
      1_001,
    );

    const res = await createAgentEventsSseHandler(store, createChatEventBus())(new Request("http://test/x"), sessionId);
    await firstPage;
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(calls).toBe(1);

    const packets = ssePackets(await readBody(res, 4_000));
    expect(calls).toBe(2);
    expect(packets.filter((packet) => packet.id !== null)).toHaveLength(1_001);
  });

  test("cancel while parked on backpressure does not load page two", async () => {
    const sessionId = randomUUID();
    const rows = Array.from({ length: 1_001 }, (_, index) => env(sessionId, index + 1, "x".repeat(2_048)));
    const loadPage = pageRows(rows);
    let calls = 0;
    let firstPageLoaded!: () => void;
    const firstPage = new Promise<void>((resolve) => {
      firstPageLoaded = resolve;
    });
    const store = fakeStore(
      sessionId,
      async (id, afterSeq, limit) => {
        calls += 1;
        const page = await loadPage(id, afterSeq, limit);
        if (calls === 1) firstPageLoaded();
        return page;
      },
      1_001,
    );

    const res = await createAgentEventsSseHandler(store, createChatEventBus())(new Request("http://test/x"), sessionId);
    const reader = res.body?.getReader();
    if (!reader) throw new Error("response has no body");
    await firstPage;
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(calls).toBe(1);

    await reader.cancel();
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(calls).toBe(1);
  });

  test("closes for resume, without replay_complete, once live events outgrow the buffer during a stalled replay", async () => {
    const sessionId = randomUUID();
    const bus = createChatEventBus();
    const rows = Array.from({ length: 1_001 }, (_, index) => env(sessionId, index + 1, "x".repeat(2_048)));
    const loadPage = pageRows(rows);
    let calls = 0;
    let firstPageLoaded!: () => void;
    const firstPage = new Promise<void>((resolve) => {
      firstPageLoaded = resolve;
    });
    const store = fakeStore(
      sessionId,
      async (id, afterSeq, limit) => {
        calls += 1;
        const page = await loadPage(id, afterSeq, limit);
        if (calls === 1) firstPageLoaded();
        return page;
      },
      1_001,
    );

    const res = await createAgentEventsSseHandler(store, bus)(new Request("http://test/x"), sessionId);
    await firstPage;
    await new Promise((resolve) => setTimeout(resolve, 50));
    const liveText = "y".repeat(64 * 1_024);
    const liveCount = Math.ceil(AGENT_SSE_REPLAY_BUFFER_MAX_BYTES / liveText.length) + 1;
    for (let index = 0; index < liveCount; index += 1) bus.publish(env(sessionId, 2_000 + index, liveText));

    const packets = ssePackets(await res.text());
    expect(calls).toBe(1);
    expect(packets.some((packet) => packet.event === "replay_complete")).toBe(false);
    expect(packets.some((packet) => Number(packet.id) >= 2_000)).toBe(false);
    expect(packets.filter((packet) => packet.id !== null).at(-1)?.id).toBe(String(rows[999]?.seq));
  });

  test("revocation while parked on backpressure closes before loading page two", async () => {
    jest.useFakeTimers();
    try {
      const sessionId = randomUUID();
      const rows = Array.from({ length: 1_001 }, (_, index) => env(sessionId, index + 1, "x".repeat(2_048)));
      const loadPage = pageRows(rows);
      let calls = 0;
      let firstPageLoaded!: () => void;
      const firstPage = new Promise<void>((resolve) => {
        firstPageLoaded = resolve;
      });
      let allowed = true;
      const store = fakeStore(
        sessionId,
        async (id, afterSeq, limit) => {
          calls += 1;
          const page = await loadPage(id, afterSeq, limit);
          if (calls === 1) firstPageLoaded();
          return page;
        },
        1_001,
      );

      const res = await createAgentEventsSseHandler(store, createChatEventBus())(
        new Request("http://test/x"),
        sessionId,
        "user-1",
        async () => allowed,
      );
      const reader = res.body?.getReader();
      if (!reader) throw new Error("response has no body");
      await firstPage;
      await Promise.resolve();
      expect(calls).toBe(1);

      allowed = false;
      jest.advanceTimersByTime(SSE_ACCESS_RECHECK_INTERVAL_MS);
      for (let i = 0; i < 10; i += 1) await Promise.resolve();
      expect(calls).toBe(1);

      let done = false;
      for (let readCount = 0; readCount < 2_000; readCount += 1) {
        if ((await reader.read()).done) {
          done = true;
          break;
        }
      }
      expect(done).toBe(true);
      expect(calls).toBe(1);
    } finally {
      jest.useRealTimers();
    }
  });
});

describe.skipIf(!DB_AVAILABLE)("GET /agent/sessions/:id/events", () => {
  let pool: PgPool;
  const taskIds: string[] = [];

  beforeAll(async () => {
    pool = await getTestPool();
  });
  afterAll(async () => {
    if (taskIds.length > 0) {
      await pool.query(`DELETE FROM tasks WHERE id = ANY($1::uuid[])`, [taskIds]);
    }
  });

  test("rejects non-UUID session id", async () => {
    const handler = createAgentEventsSseHandler(createAgentSessionStore(pool), createChatEventBus());
    await expect(handler(new Request("http://test/x"), "not-a-uuid")).rejects.toBeInstanceOf(ValidationError);
  });

  test("404 when session not found", async () => {
    const handler = createAgentEventsSseHandler(createAgentSessionStore(pool), createChatEventBus());
    await expect(handler(new Request("http://test/x"), randomUUID())).rejects.toBeInstanceOf(NotFoundError);
  });

  test("replay sends every persisted envelope as id+data packets", async () => {
    const store = createAgentSessionStore(pool);
    const bus = createChatEventBus();
    const { sessionId, taskId } = await seedSession(pool);
    taskIds.push(taskId);
    for (const seq of [1, 2, 3]) {
      await store.appendMessage(env(sessionId, seq, `m${seq}`));
    }
    const handler = createAgentEventsSseHandler(store, bus);
    const res = await handler(new Request("http://test/x"), sessionId);
    const body = await readBody(res, 400);
    const packets = ssePackets(body);
    expect(packets.length).toBeGreaterThanOrEqual(3);
    expect(packets.slice(0, 3).map((p) => p.id)).toEqual(["1", "2", "3"]);
    expect((packets[0]?.data as AgentEventEnvelope).message_type).toBe("message");
    expect(packets[3]).toEqual({ event: "replay_complete", id: null, data: { after_seq: 3 } });
  });

  test("live pub: bus.publish(env) after subscribe shows up in the stream", async () => {
    const store = createAgentSessionStore(pool);
    const bus = createChatEventBus();
    const { sessionId, taskId } = await seedSession(pool);
    taskIds.push(taskId);

    const handler = createAgentEventsSseHandler(store, bus);
    const res = await handler(new Request("http://test/x"), sessionId);
    // Drain initial retry+keepalive headers so reader is past replay.
    const reader = res.body?.getReader();
    if (!reader) throw new Error("response has no body");
    const dec = new TextDecoder();
    let acc = "";
    // Burn the `retry: 3000` packet first.
    const initial = await reader.read();
    acc += dec.decode(initial.value, { stream: true });

    // Publish a live envelope and read until we see it.
    const live = env(sessionId, 99, "live");
    await store.appendMessage(live); // also persist so replay watermark would match it
    bus.publish(live);

    const start = Date.now();
    while (!acc.includes(`"seq":99`) && Date.now() - start < 2000) {
      const r = await reader.read();
      if (r.done) break;
      acc += dec.decode(r.value, { stream: true });
    }
    try {
      reader.releaseLock();
    } catch {
      /* ignore */
    }
    expect(acc).toContain(`"seq":99`);
  });

  test("Last-Event-ID skips replayed envelopes ≤ watermark", async () => {
    const store = createAgentSessionStore(pool);
    const bus = createChatEventBus();
    const { sessionId, taskId } = await seedSession(pool);
    taskIds.push(taskId);
    for (const seq of [1, 2, 3, 4, 5]) {
      await store.appendMessage(env(sessionId, seq, `m${seq}`));
    }
    const handler = createAgentEventsSseHandler(store, bus);
    const res = await handler(new Request("http://test/x", { headers: { "Last-Event-ID": "3" } }), sessionId);
    const body = await readBody(res, 200);
    const packets = ssePackets(body);
    const ids = packets.map((p) => p.id).filter(Boolean);
    expect(ids).not.toContain("1");
    expect(ids).not.toContain("2");
    expect(ids).not.toContain("3");
    expect(ids).toContain("4");
    expect(ids).toContain("5");
  });
});
