/**
 * The brokered `agents` server: the turn comes from the signed token, never the
 * body, and a long sub-agent call streams progress notes so no idle timeout
 * between the VM and the worker cuts it off.
 */

import { describe, expect, test } from "bun:test";
import type { AgentCallInputInit, AgentCallResult } from "@/agent/agent-call/contract.ts";
import {
  createRunAgentCaller,
  createRunAgentTurnRegistry,
  type RunAgentCaller,
} from "@/agent/run-agent/cross-worker.ts";
import { createRunAgentTurnUsage, registerRunAgentTurnHost } from "@/agent/run-agent/turn-host.ts";
import type { AgentSession } from "@/agent/session.ts";
import type { PgPool } from "@/db/pool.ts";
import type { RuntimeTokenStore } from "@/runtime/runtime-token-store.ts";
import { handleStudioToolsProxy } from "../studio-tools.ts";

const SESSION_ID = "11111111-1111-4111-8111-111111111111";
const TURN_ID = "22222222-2222-4222-8222-222222222222";
const allowAll = { check: async () => ({ allowed: true as const, retryAfterMs: 0 }) };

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

function toolCall(args: Record<string, unknown>): Request {
  return new Request("https://studio.example.test/proxy/studio-tools/agents", {
    method: "POST",
    headers: {
      Authorization: "Bearer rt_abc",
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
      // Claude Code's protocol version, on which the SDK opens each stream with a priming event.
      "Mcp-Protocol-Version": "2025-11-25",
    },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 7,
      method: "tools/call",
      params: { name: "run_agent", arguments: args },
    }),
  });
}

function deps(runAgent: RunAgentCaller | undefined, runAgentKeepaliveMs = 20) {
  return {
    pool: {} as PgPool,
    store: {
      getById: async (id: string) => ({ id, task_id: "task-1", provider: "codex" }) as AgentSession,
      getOrCreate: async (): Promise<never> => {
        throw new Error("must not create a session");
      },
    },
    runtimeTokenStore,
    rateLimiter: allowAll as never,
    runAgent,
    runAgentKeepaliveMs,
  };
}

/** The JSON-RPC messages of an SSE body, in order. */
async function sseMessages(response: Response): Promise<Array<Record<string, unknown>>> {
  const text = await response.text();
  return (
    text
      .split("\n")
      // An empty `data: ` line is the SDK's priming event, which carries no message.
      .filter((line) => line.startsWith("data: ") && line.length > "data: ".length)
      .map((line) => JSON.parse(line.slice("data: ".length)) as Record<string, unknown>)
  );
}

/** Reads a streaming answer until its first SSE event id. */
async function firstEventId(response: Response): Promise<string> {
  const reader = (response.body as ReadableStream<Uint8Array>).getReader();
  const decoder = new TextDecoder();
  let text = "";
  for (;;) {
    const { value, done } = await reader.read();
    if (done) throw new Error(`stream ended without an event id: ${text}`);
    text += decoder.decode(value, { stream: true });
    const id = /^id: (\S+)$/m.exec(text)?.[1];
    if (id) return id;
  }
}

/**
 * A live turn's host behind a real HTTP broker, with a child that runs until
 * released. `billingKeys` records every child run's billing key.
 */
function liveTurn(keepaliveMs?: number) {
  let release!: () => void;
  const released = new Promise<void>((resolve) => {
    release = resolve;
  });
  let launch!: () => void;
  const launched = new Promise<void>((resolve) => {
    launch = resolve;
  });
  const billingKeys: (string | undefined)[] = [];
  const runner = {
    async run(call: AgentCallInputInit): Promise<AgentCallResult> {
      billingKeys.push(call.billingOccurrenceKey);
      launch();
      await released;
      return {
        occurrenceId: call.occurrenceId,
        provider: "codex",
        model: "gpt-6.1-sol",
        status: "completed",
        text: "the answer",
        finalText: "the answer",
      };
    },
  };
  const registry = createRunAgentTurnRegistry();
  const host = registerRunAgentTurnHost(
    {
      registry,
      usage: createRunAgentTurnUsage(),
      resolveRoute: async () => ({ ok: true, route: { provider: "codex", model: "gpt-6.1-sol", effort: null } }),
    },
    { sessionId: SESSION_ID, turnMessageId: TURN_ID, runner, turnSignal: new AbortController().signal },
  );
  const caller = createRunAgentCaller({
    registry,
    publisher: { publish: async () => 0 },
    openBlockingClient: () => ({ blpop: async () => null, disconnect: () => undefined }),
  });
  const server = Bun.serve({ port: 0, fetch: (req) => handleStudioToolsProxy(req, deps(caller, keepaliveMs)) });
  const post = (args: Record<string, unknown>, signal?: AbortSignal) =>
    fetch(`http://127.0.0.1:${server.port}/proxy/studio-tools/agents`, {
      method: "POST",
      headers: {
        Authorization: "Bearer rt_abc",
        "Content-Type": "application/json",
        Accept: "application/json, text/event-stream",
        "Mcp-Protocol-Version": "2025-11-25",
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 7,
        method: "tools/call",
        params: { name: "run_agent", arguments: args, _meta: { progressToken: 7 } },
      }),
      ...(signal ? { signal } : {}),
    });
  // The MCP client's resume of a broken stream: GET with the last event id it holds.
  const resume = (lastEventId: string | null) =>
    fetch(`http://127.0.0.1:${server.port}/proxy/studio-tools/agents`, {
      headers: {
        Authorization: "Bearer rt_abc",
        Accept: "text/event-stream",
        "Mcp-Protocol-Version": "2025-11-25",
        ...(lastEventId === null ? {} : { "Last-Event-ID": lastEventId }),
      },
    });
  const resultOf = async (response: Response) => {
    const message = (await sseMessages(response)).find((m) => m.id === 7) as {
      result: { content: { text: string }[] };
    };
    return JSON.parse(message.result.content[0]?.text ?? "") as Record<string, unknown>;
  };
  return {
    post,
    resume,
    resultOf,
    release,
    launched,
    billingKeys,
    async stop() {
      server.stop(true);
      await host.stop();
    },
  };
}

describe("studio tools broker: agents", () => {
  test("runs the call for the token's turn and streams progress until the result", async () => {
    const calls: unknown[] = [];
    const caller: RunAgentCaller = {
      async call(scope, request) {
        calls.push({ scope, request });
        await Bun.sleep(90);
        return { ok: true, result: { status: "completed", text: "done", provider: "codex", model: "gpt-6.1-sol" } };
      },
    };
    const response = await handleStudioToolsProxy(
      toolCall({ agent: "codex", prompt: "review", turnMessageId: "forged" }),
      deps(caller),
    );
    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toContain("text/event-stream");
    const messages = await sseMessages(response);
    const result = messages.find((message) => message.id === 7) as { result: { content: { text: string }[] } };
    expect(JSON.parse(result.result.content[0]?.text ?? "")).toEqual({
      status: "completed",
      text: "done",
      provider: "codex",
      model: "gpt-6.1-sol",
    });
    expect(messages.filter((message) => message.method === "notifications/message").length).toBeGreaterThan(0);
    expect(calls).toEqual([
      {
        scope: { sessionId: SESSION_ID, turnMessageId: TURN_ID },
        request: { prompt: "review", agent: "codex", isolated: false },
      },
    ]);
  });

  test("a dropped call loses no answer: the sub-agent keeps working, runs once, and a new call with its agent_id gets the answer", async () => {
    const turn = liveTurn();
    try {
      const started = await turn.resultOf(await turn.post({ agent: "codex", prompt: "review" }));
      expect(started).toMatchObject({ status: "running", provider: "codex" });
      const agentId = started.agent_id as string;

      // The wait's connection drops while the child works, as on the VM-to-Studio leg.
      const lost = new AbortController();
      const dropped = await turn.post({ agent_id: agentId }, lost.signal);
      expect(dropped.status).toBe(200);
      lost.abort();
      await dropped.text().catch(() => undefined);

      turn.release();
      const answer = await turn.resultOf(await turn.post({ agent_id: agentId }));
      expect(answer).toEqual({
        status: "completed",
        agent_id: agentId,
        text: "the answer",
        provider: "codex",
        model: "gpt-6.1-sol",
        starts_left: 7,
      });
      // Asking again returns the kept answer: the child ran, and is billed, exactly once.
      expect(await turn.resultOf(await turn.post({ agent_id: agentId }))).toEqual(answer);
      expect(turn.billingKeys).toHaveLength(1);
    } finally {
      await turn.stop();
    }
  });

  test("a wait whose stream breaks is resumed with GET + Last-Event-ID: the same call gets the answer, and the sub-agent runs once", async () => {
    // No progress note is due for a minute: the id comes with the wait's first event.
    const turn = liveTurn(60_000);
    try {
      const started = await turn.resultOf(await turn.post({ agent: "codex", prompt: "review" }));
      const agentId = started.agent_id as string;

      // The wait's stream breaks on the way to the agent's machine after its first event.
      const lost = new AbortController();
      const waiting = await turn.post({ agent_id: agentId }, lost.signal);
      const lastEventId = await firstEventId(waiting);
      lost.abort();

      turn.release();
      const resumed = await turn.resume(lastEventId);
      expect(resumed.status).toBe(200);
      expect(resumed.headers.get("content-type")).toContain("text/event-stream");
      const text = await resumed.text();
      // Ids and progress count on from the event the client holds: none repeats one it already saw.
      const held = Number(lastEventId.split(".").at(-1));
      const sent = [...text.matchAll(/^id: rw1\.[\w-]+\.(\d+)$/gm)].map((match) => Number(match[1]));
      expect(sent.length).toBeGreaterThan(0);
      expect(Math.min(...sent)).toBeGreaterThan(held);
      const progress = (await sseMessages(new Response(text)))
        .filter((message) => message.method === "notifications/progress")
        .map((message) => (message.params as { progress: number }).progress);
      expect(progress.length).toBeGreaterThan(0);
      expect(Math.min(...progress)).toBeGreaterThan(held);
      // The answer is the response to the call the client is still waiting on (JSON-RPC id 7).
      expect(await turn.resultOf(new Response(text))).toEqual({
        status: "completed",
        agent_id: agentId,
        text: "the answer",
        provider: "codex",
        model: "gpt-6.1-sol",
        starts_left: 7,
      });
      expect(turn.billingKeys).toHaveLength(1);
    } finally {
      await turn.stop();
    }
  });

  test("a start answers without event ids, and a GET without a wait's event id stays the idle server stream", async () => {
    const calls: unknown[] = [];
    const caller: RunAgentCaller = {
      async call(_scope, request) {
        calls.push(request);
        return {
          ok: true,
          result: { status: "running", agent_id: "a-1", text: "Started.", provider: "codex", model: null },
        };
      },
    };
    const start = await handleStudioToolsProxy(toolCall({ agent: "codex", prompt: "review" }), deps(caller));
    // On 2025-11-25 the SDK's priming event is the stream's one `id:` line, and it is empty:
    // a start gives the client nothing to resume.
    const startText = await start.text();
    expect(startText).toMatch(/^id: $/m);
    expect(startText).not.toMatch(/^id: \S/m);
    for (const lastEventId of [null, "bc5446e7-2bb4-4389-8a05-0e5e1cc49152_0"]) {
      const gone = new AbortController();
      const idle = await handleStudioToolsProxy(
        new Request("https://studio.example.test/proxy/studio-tools/agents", {
          headers: {
            Authorization: "Bearer rt_abc",
            Accept: "text/event-stream",
            ...(lastEventId === null ? {} : { "Last-Event-ID": lastEventId }),
          },
          signal: gone.signal,
        }),
        deps(caller),
      );
      expect(idle.status).toBe(200);
      // Open with nothing to say: no wait runs for it.
      const reader = (idle.body as ReadableStream<Uint8Array>).getReader();
      expect(await Promise.race([reader.read(), Bun.sleep(100).then(() => "idle" as const)])).toBe("idle");
      gone.abort();
      await reader.cancel();
    }
    expect(calls).toEqual([{ prompt: "review", agent: "codex", isolated: false }]);
  });

  test("a dropped wait the agent never repeats is not lost: its next start names that sub-agent as finished", async () => {
    const turn = liveTurn();
    try {
      const first = await turn.resultOf(await turn.post({ agent: "codex", prompt: "review" }));
      const firstId = first.agent_id as string;
      // The wait drops; the agent's client reports only its own transport error, with no agent_id.
      const lost = new AbortController();
      const dropped = await turn.post({ agent_id: firstId }, lost.signal);
      lost.abort();
      await dropped.text().catch(() => undefined);
      turn.release();

      // The agent moves on and starts other work instead of waiting again.
      const second = await turn.resultOf(await turn.post({ agent: "codex", prompt: "a second review" }));
      expect(second).toMatchObject({
        status: "running",
        other_sub_agents: [{ agent_id: firstId, status: "completed" }],
      });
      // That tells it an answer is kept for it, and one wait reads it.
      expect(await turn.resultOf(await turn.post({ agent_id: firstId }))).toMatchObject({
        status: "completed",
        agent_id: firstId,
        text: "the answer",
      });
      expect(turn.billingKeys).toHaveLength(2);
    } finally {
      await turn.stop();
    }
  });

  test("a dropped start loses no answer: the same start again names the one sub-agent, which runs and is billed once", async () => {
    const turn = liveTurn();
    try {
      // The start's answer never reaches the caller: the child launched, then the connection dropped.
      const lost = new AbortController();
      const dropped = await turn.post({ agent: "codex", prompt: "review" }, lost.signal);
      await turn.launched;
      lost.abort();
      await dropped.text().catch(() => undefined);

      // The agent never saw an agent_id, so it makes the same start again.
      const retried = await turn.resultOf(await turn.post({ agent: "codex", prompt: "review" }));
      expect(retried).toMatchObject({ status: "running", provider: "codex" });
      turn.release();
      const answer = await turn.resultOf(await turn.post({ agent_id: retried.agent_id as string }));
      expect(answer).toEqual({
        status: "completed",
        agent_id: retried.agent_id,
        text: "the answer",
        provider: "codex",
        model: "gpt-6.1-sol",
        starts_left: 7,
      });
      expect(turn.billingKeys).toHaveLength(1);
    } finally {
      await turn.stop();
    }
  });

  test("answers 503 when this server cannot reach a turn's worker", async () => {
    const response = await handleStudioToolsProxy(toolCall({ prompt: "review" }), deps(undefined));
    expect(response.status).toBe(503);
  });
});
