/**
 * Bun's `idleTimeout` closes a response still open that long after its request
 * was read, even while the response keeps sending bytes. A `run_agent` wait
 * holds its call for up to five minutes against the server's 255 s, so the
 * worker itself cut the agent's call mid-wait and the agent was told the
 * transport dropped. These tests run the real broker behind a real server with
 * a one-second clock.
 */

import { describe, expect, test } from "bun:test";
import type { RunAgentCaller } from "@/agent/run-agent/cross-worker.ts";
import type { AgentSession } from "@/agent/session.ts";
import type { PgPool } from "@/db/pool.ts";
import type { RuntimeTokenStore } from "@/runtime/runtime-token-store.ts";
import { createRunAgentWaitEventIds } from "@/sandbox/proxy/run-agent-wait-resume.ts";
import { handleStudioToolsProxy } from "@/sandbox/proxy/studio-tools.ts";
import { type ApiServer, keepEventStreamOpen, listenApiServer } from "../server-listen.ts";

const SESSION_ID = "11111111-1111-4111-8111-111111111111";
const TURN_ID = "22222222-2222-4222-8222-222222222222";
/**
 * The test server's clock. Bun checks it on a coarse tick (about 4 s), so a
 * one-second clock fires at most about 4 s after the request; the child runs
 * past that.
 */
const IDLE_TIMEOUT_SEC = 1;
const CHILD_RUN_MS = 5_500;
const TEST_TIMEOUT_MS = 15_000;

const runtimeTokenStore: Pick<RuntimeTokenStore, "verifyBoundTurn"> = {
  async verifyBoundTurn() {
    return {
      ok: true,
      tokenId: "tok-1",
      serverId: "srv-1",
      teamId: "team-1",
      projectId: null,
      sessionId: SESSION_ID,
      turnId: TURN_ID,
    };
  },
};

const slowChild: RunAgentCaller = {
  async call() {
    await Bun.sleep(CHILD_RUN_MS);
    return { ok: true, result: { status: "completed", text: "done", provider: "codex", model: "gpt-6.1-sol" } };
  },
};

const brokerDeps = {
  pool: {} as PgPool,
  store: {
    getById: async (id: string) => ({ id, task_id: "task-1", provider: "claude" }) as AgentSession,
    getOrCreate: async (): Promise<never> => {
      throw new Error("must not create a session");
    },
  },
  runtimeTokenStore,
  rateLimiter: { check: async () => ({ allowed: true as const, retryAfterMs: 0 }) } as never,
  runAgent: slowChild,
  runAgentKeepaliveMs: 200,
};

/** The broker behind a plain server on the short clock, without the production rule. */
function bareBrokerServer() {
  return Bun.serve({
    port: 0,
    idleTimeout: IDLE_TIMEOUT_SEC,
    fetch: (req) => handleStudioToolsProxy(req, brokerDeps),
  });
}

/**
 * The production listener. `handle` puts each request on the short clock, as the
 * 255 s one would be, so the rule `listenApiServer` applies to the answer decides.
 */
function listen(answer: (req: Request) => Promise<Response>): ApiServer {
  const server: ApiServer = listenApiServer({
    port: 0,
    maxRequestBodySize: 1024 * 1024,
    browserStream: null,
    handle: async (req) => {
      server.timeout(req, IDLE_TIMEOUT_SEC);
      return answer(req);
    },
  });
  return server;
}

/** The run_agent result text, or the error that ended the call. */
async function waitOnChild(origin: URL): Promise<{ text?: string; error?: string; keepalives: number }> {
  let body = "";
  try {
    const response = await fetch(new URL("/proxy/studio-tools/agents", origin), {
      method: "POST",
      headers: {
        Authorization: "Bearer rt_abc",
        "Content-Type": "application/json",
        Accept: "application/json, text/event-stream",
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 7,
        method: "tools/call",
        params: { name: "run_agent", arguments: { agent_id: "a1b2c3d4" } },
      }),
    });
    if (!response.body) return { error: `no body (${response.status})`, keepalives: 0 };
    const reader = response.body.pipeThrough(new TextDecoderStream()).getReader();
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      body += value;
    }
  } catch (error) {
    return { error: String(error), keepalives: countKeepalives(body) };
  }
  const result = body
    .split("\n")
    .filter((line) => line.startsWith("data: "))
    .map((line) => JSON.parse(line.slice("data: ".length)) as { id?: number; result?: { content: { text: string }[] } })
    .find((message) => message.id === 7);
  return { text: result?.result?.content[0]?.text, keepalives: countKeepalives(body) };
}

function countKeepalives(body: string): number {
  return body.split("sub-agent running").length - 1;
}

describe("API server idle clock", () => {
  test(
    "without the rule, the server cuts a run_agent wait at its clock although keepalives were flowing",
    async () => {
      const server = bareBrokerServer();
      try {
        const outcome = await waitOnChild(server.url);
        expect(outcome.error).toContain("socket connection was closed unexpectedly");
        expect(outcome.keepalives).toBeGreaterThan(0);
        expect(outcome.text).toBeUndefined();
      } finally {
        server.stop(true);
      }
    },
    TEST_TIMEOUT_MS,
  );

  test(
    "a run_agent wait longer than the clock reaches its result",
    async () => {
      const server = listen((req) => handleStudioToolsProxy(req, brokerDeps));
      try {
        const outcome = await waitOnChild(server.url);
        expect(outcome.error).toBeUndefined();
        expect(JSON.parse(outcome.text ?? "")).toMatchObject({ status: "completed", text: "done" });
      } finally {
        server.stop(true);
      }
    },
    TEST_TIMEOUT_MS,
  );

  test(
    "a broken wait resumed with GET + Last-Event-ID is an event stream too, so it also outlives the clock",
    async () => {
      const server = listen((req) => handleStudioToolsProxy(req, brokerDeps));
      try {
        // The id the client holds from the wait's broken stream.
        const ids = createRunAgentWaitEventIds();
        ids.nameWait({ requestId: 7, agentId: "a1b2c3d4", progressToken: null });
        const lastEventId = await ids.eventStore.storeEvent("stream", { jsonrpc: "2.0", method: "x" });
        const response = await fetch(new URL("/proxy/studio-tools/agents", server.url), {
          headers: { Authorization: "Bearer rt_abc", Accept: "text/event-stream", "Last-Event-ID": lastEventId },
        });
        const body = await response.text();
        const result = body
          .split("\n")
          .filter((line) => line.startsWith("data: ") && line.length > "data: ".length)
          .map(
            (line) =>
              JSON.parse(line.slice("data: ".length)) as { id?: number; result?: { content: { text: string }[] } },
          )
          .find((message) => message.id === 7);
        expect(countKeepalives(body)).toBeGreaterThan(0);
        expect(JSON.parse(result?.result?.content[0]?.text ?? "")).toMatchObject({ status: "completed", text: "done" });
      } finally {
        server.stop(true);
      }
    },
    TEST_TIMEOUT_MS,
  );

  test(
    "an answer that is not an event stream still has the clock",
    async () => {
      const server = listen(async () => {
        await Bun.sleep(CHILD_RUN_MS);
        return Response.json({ ok: true });
      });
      try {
        const error = await fetch(server.url).then(
          () => null,
          (err: unknown) => String(err),
        );
        expect(error).toContain("socket connection was closed unexpectedly");
      } finally {
        server.stop(true);
      }
    },
    TEST_TIMEOUT_MS,
  );

  test("only an event-stream media type, parameters and case aside, is taken off the clock", () => {
    const lifted: Request[] = [];
    const server = { timeout: (req: Request) => void lifted.push(req) };
    const req = new Request("http://localhost/");
    const withType = (type: string) => new Response("", { headers: { "content-type": type } });

    keepEventStreamOpen(server, req, withType("Text/Event-Stream; charset=utf-8"));
    expect(lifted).toHaveLength(1);
    for (const type of ["application/json", "text/plain", "text/event-streamx"]) {
      keepEventStreamOpen(server, req, withType(type));
    }
    keepEventStreamOpen(server, req, new Response(null));
    expect(lifted).toHaveLength(1);
    // An in-process `server.fetch(request)` gets no server from Bun.
    expect(keepEventStreamOpen(undefined, req, withType("text/event-stream")).status).toBe(200);
  });
});
