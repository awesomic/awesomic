import { describe, expect, test } from "bun:test";
import type { AgentActivity } from "@/shared/agent-activity-wire.ts";
import {
  AGENT_ACTIVITY_MIN_INTERVAL_MS,
  type AgentActivityThrottleClock,
  type AnthropicProxyActivity,
  anthropicStreamActivity,
  createAgentActivityThrottle,
  wrapAnthropicResponseWithMessageDeltas,
} from "../proxy/anthropic-message-deltas.ts";

const encoder = new TextEncoder();
const TURN_ID = "turn-1";
const scope = (sessionId: string) => ({ sessionId, turnId: TURN_ID });

/** The tee observes on its own branch of the body; wait for it instead of racing the client read. */
async function eventually(check: () => boolean): Promise<void> {
  for (let attempt = 0; attempt < 200 && !check(); attempt++) await Bun.sleep(1);
}

function fragmentedSseResponse(parts: string[]): Response {
  return new Response(
    new ReadableStream<Uint8Array>({
      start(controller) {
        for (const part of parts) controller.enqueue(encoder.encode(part));
        controller.close();
      },
    }),
    { headers: { "content-type": "text/event-stream; charset=utf-8", "x-upstream": "kept" } },
  );
}

describe("Anthropic proxy message deltas", () => {
  test("observes upstream deltas eagerly when the Claude client delays reading its response", async () => {
    const body = [
      `data: ${JSON.stringify({ type: "message_start", message: { id: "msg_eager" } })}`,
      ``,
      `data: ${JSON.stringify({ type: "content_block_delta", delta: { type: "text_delta", text: "live" } })}`,
      ``,
    ].join("\n");
    const deltas: Array<{ sessionId: string; messageId: string; textDelta: string }> = [];
    const wrapped = wrapAnthropicResponseWithMessageDeltas(fragmentedSseResponse([body]), scope("session-eager"), {
      onMessageDelta: (delta) => deltas.push(delta),
    });

    await eventually(() => deltas.length >= 1);
    expect(deltas).toEqual([{ sessionId: "session-eager", messageId: "msg_eager", textDelta: "live" }]);
    expect(await wrapped.text()).toBe(body);
  });

  test("streams text deltas with the upstream message id while preserving response bytes", async () => {
    const body = [
      `event: message_start`,
      `data: ${JSON.stringify({ type: "message_start", message: { id: "msg_live_1" } })}`,
      ``,
      `event: content_block_delta`,
      `data: ${JSON.stringify({ type: "content_block_delta", delta: { type: "text_delta", text: "Hel" } })}`,
      ``,
      `event: content_block_delta`,
      `data: ${JSON.stringify({ type: "content_block_delta", delta: { type: "text_delta", text: "lo" } })}`,
      ``,
      `event: message_stop`,
      `data: ${JSON.stringify({ type: "message_stop" })}`,
      ``,
    ].join("\n");
    const deltas: Array<{ sessionId: string; messageId: string; textDelta: string }> = [];
    const splitAt = body.indexOf('"Hel"') + 2;
    const wrapped = wrapAnthropicResponseWithMessageDeltas(
      fragmentedSseResponse([body.slice(0, splitAt), body.slice(splitAt)]),
      scope("session-1"),
      { onMessageDelta: (delta) => deltas.push(delta) },
    );

    expect(wrapped.headers.get("x-upstream")).toBe("kept");
    expect(await wrapped.text()).toBe(body);
    await eventually(() => deltas.length >= 2);
    expect(deltas).toEqual([
      { sessionId: "session-1", messageId: "msg_live_1", textDelta: "Hel" },
      { sessionId: "session-1", messageId: "msg_live_1", textDelta: "lo" },
    ]);
  });

  test("ignores malformed, thinking, and unscoped text events without changing the body", async () => {
    const body = [
      `data: not-json`,
      ``,
      `data: ${JSON.stringify({ type: "content_block_delta", delta: { type: "text_delta", text: "early" } })}`,
      ``,
      `data: ${JSON.stringify({ type: "message_start", message: { id: "msg_2" } })}`,
      ``,
      `data: ${JSON.stringify({ type: "content_block_delta", delta: { type: "thinking_delta", thinking: "secret" } })}`,
      ``,
    ].join("\n");
    let calls = 0;
    const wrapped = wrapAnthropicResponseWithMessageDeltas(fragmentedSseResponse([body]), scope("session-2"), {
      onMessageDelta: () => {
        calls++;
      },
    });

    expect(await wrapped.text()).toBe(body);
    expect(calls).toBe(0);
  });

  test("does not inspect non-SSE or failed responses and callback failures never break passthrough", async () => {
    const json = new Response('{"ok":true}', { headers: { "content-type": "application/json" } });
    let calls = 0;
    expect(
      await wrapAnthropicResponseWithMessageDeltas(json, scope("session-3"), {
        onMessageDelta: () => {
          calls++;
        },
      }).text(),
    ).toBe('{"ok":true}');

    const sse = [
      `data: ${JSON.stringify({ type: "message_start", message: { id: "msg_3" } })}`,
      ``,
      `data: ${JSON.stringify({ type: "content_block_delta", delta: { type: "text_delta", text: "safe" } })}`,
      ``,
    ].join("\n");
    const wrapped = wrapAnthropicResponseWithMessageDeltas(fragmentedSseResponse([sse]), scope("session-3"), {
      onMessageDelta: () => {
        throw new Error("observer failed");
      },
      onActivity: () => {
        throw new Error("observer failed");
      },
    });
    expect(await wrapped.text()).toBe(sse);
    expect(calls).toBe(0);
  });

  test("tees the model's thinking and tool starts as activity without reading text or tool input", async () => {
    const body = [
      `data: ${JSON.stringify({ type: "message_start", message: { id: "msg_act" } })}`,
      ``,
      `data: ${JSON.stringify({ type: "content_block_start", index: 0, content_block: { type: "thinking", thinking: "" } })}`,
      ``,
      `data: ${JSON.stringify({ type: "content_block_delta", index: 0, delta: { type: "thinking_delta", thinking: "plan the hero" } })}`,
      ``,
      `data: ${JSON.stringify({ type: "content_block_delta", index: 0, delta: { type: "thinking_delta", thinking: " section" } })}`,
      ``,
      `data: ${JSON.stringify({ type: "content_block_start", index: 1, content_block: { type: "tool_use", id: "toolu_1", name: "Write", input: {} } })}`,
      ``,
      `data: ${JSON.stringify({ type: "content_block_delta", index: 1, delta: { type: "input_json_delta", partial_json: '{"file_path":"/secret' } })}`,
      ``,
      `data: ${JSON.stringify({ type: "message_stop" })}`,
      ``,
    ].join("\n");
    const activity: AnthropicProxyActivity[] = [];
    const wrapped = wrapAnthropicResponseWithMessageDeltas(fragmentedSseResponse([body]), scope("session-act"), {
      onActivity: (observed) => activity.push(observed),
    });

    expect(await wrapped.text()).toBe(body);
    await Bun.sleep(AGENT_ACTIVITY_MIN_INTERVAL_MS + 50);
    // One per phase change: the repeated thinking deltas collapse, and the
    // tool start held inside the throttle window still lands when it ends.
    expect(activity).toEqual([
      { sessionId: "session-act", turnId: TURN_ID, activity: { phase: "thinking" } },
      { sessionId: "session-act", turnId: TURN_ID, activity: { phase: "tool", toolName: "Write" } },
    ]);
    expect(JSON.stringify(activity)).not.toContain("hero");
    expect(JSON.stringify(activity)).not.toContain("secret");
  });

  test("an aborted request never publishes the phase it was holding back", async () => {
    const body = [
      `data: ${JSON.stringify({ type: "message_start", message: { id: "msg_abort" } })}`,
      ``,
      `data: ${JSON.stringify({ type: "content_block_start", index: 0, content_block: { type: "thinking" } })}`,
      ``,
      `data: ${JSON.stringify({ type: "content_block_start", index: 1, content_block: { type: "tool_use", name: "Bash" } })}`,
      ``,
    ].join("\n");
    let release: (() => void) | null = null;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    const upstream = new Response(
      new ReadableStream<Uint8Array>({
        async start(controller) {
          controller.enqueue(encoder.encode(`${body}\n`));
          await held;
          controller.close();
        },
      }),
      { headers: { "content-type": "text/event-stream" } },
    );
    const abort = new AbortController();
    const activity: AnthropicProxyActivity[] = [];
    const wrapped = wrapAnthropicResponseWithMessageDeltas(
      upstream,
      scope("session-abort"),
      { onActivity: (observed) => activity.push(observed) },
      abort.signal,
    );
    await Bun.sleep(10);
    abort.abort();
    (release as (() => void) | null)?.();
    await wrapped.text().catch(() => undefined);
    await Bun.sleep(AGENT_ACTIVITY_MIN_INTERVAL_MS + 50);

    expect(activity).toEqual([{ sessionId: "session-abort", turnId: TURN_ID, activity: { phase: "thinking" } }]);
  });

  test("a response with no signed turn publishes no activity, only its text", async () => {
    const body = [
      `data: ${JSON.stringify({ type: "message_start", message: { id: "msg_unscoped" } })}`,
      ``,
      `data: ${JSON.stringify({ type: "content_block_start", index: 0, content_block: { type: "thinking" } })}`,
      ``,
      `data: ${JSON.stringify({ type: "content_block_delta", delta: { type: "text_delta", text: "ok" } })}`,
      ``,
    ].join("\n");
    const activity: AnthropicProxyActivity[] = [];
    const deltas: unknown[] = [];
    const wrapped = wrapAnthropicResponseWithMessageDeltas(
      fragmentedSseResponse([body]),
      { sessionId: "session-unscoped", turnId: null },
      { onActivity: (observed) => activity.push(observed), onMessageDelta: (delta) => deltas.push(delta) },
    );
    expect(await wrapped.text()).toBe(body);
    await eventually(() => deltas.length >= 1);
    await Bun.sleep(AGENT_ACTIVITY_MIN_INTERVAL_MS + 50);
    expect(deltas).toHaveLength(1);
    expect(activity).toEqual([]);
  });

  test("text deltas keep streaming when only the message-delta observer is wired", async () => {
    const body = [
      `data: ${JSON.stringify({ type: "message_start", message: { id: "msg_text_only" } })}`,
      ``,
      `data: ${JSON.stringify({ type: "content_block_start", index: 0, content_block: { type: "thinking" } })}`,
      ``,
      `data: ${JSON.stringify({ type: "content_block_delta", delta: { type: "text_delta", text: "hi" } })}`,
      ``,
    ].join("\n");
    const deltas: unknown[] = [];
    const wrapped = wrapAnthropicResponseWithMessageDeltas(fragmentedSseResponse([body]), scope("session-t"), {
      onMessageDelta: (delta) => deltas.push(delta),
    });
    expect(await wrapped.text()).toBe(body);
    await eventually(() => deltas.length >= 1);
    expect(deltas).toEqual([{ sessionId: "session-t", messageId: "msg_text_only", textDelta: "hi" }]);
  });
});

describe("anthropicStreamActivity", () => {
  test("names the admitted block types and ignores every other event", () => {
    expect(anthropicStreamActivity({ type: "content_block_start", content_block: { type: "thinking" } })).toEqual({
      phase: "thinking",
    });
    expect(
      anthropicStreamActivity({ type: "content_block_start", content_block: { type: "redacted_thinking" } }),
    ).toEqual({ phase: "thinking" });
    expect(anthropicStreamActivity({ type: "content_block_delta", delta: { type: "thinking_delta" } })).toEqual({
      phase: "thinking",
    });
    expect(
      anthropicStreamActivity({
        type: "content_block_start",
        content_block: { type: "tool_use", name: "mcp__studio__deploy_preview" },
      }),
    ).toEqual({ phase: "tool", toolName: "mcp__studio__deploy_preview" });
    expect(
      anthropicStreamActivity({
        type: "content_block_start",
        content_block: { type: "server_tool_use", name: "web_search" },
      }),
    ).toEqual({ phase: "tool", toolName: "web_search" });

    expect(anthropicStreamActivity({ type: "content_block_start", content_block: { type: "text" } })).toBeNull();
    expect(
      anthropicStreamActivity({ type: "content_block_start", content_block: { type: "future_block" } }),
    ).toBeNull();
    expect(anthropicStreamActivity({ type: "content_block_delta", delta: { type: "text_delta" } })).toBeNull();
    expect(anthropicStreamActivity({ type: "content_block_delta", delta: { type: "input_json_delta" } })).toBeNull();
    expect(anthropicStreamActivity({ type: "content_block_delta", delta: { type: "signature_delta" } })).toBeNull();
    expect(anthropicStreamActivity({ type: "message_delta" })).toBeNull();
  });

  test("drops a tool name outside Anthropic's tool-name grammar", () => {
    for (const name of ["", "has space", "x".repeat(129), "tab\tname", 42]) {
      expect(
        anthropicStreamActivity({ type: "content_block_start", content_block: { type: "tool_use", name } }),
      ).toBeNull();
    }
  });
});

describe("createAgentActivityThrottle", () => {
  function fakeClock(): AgentActivityThrottleClock & { advance(ms: number): void } {
    let now = 0;
    const timers: Array<{ at: number; callback: () => void; handle: number }> = [];
    let nextHandle = 1;
    return {
      now: () => now,
      setTimer(callback, delayMs) {
        const handle = nextHandle++;
        timers.push({ at: now + delayMs, callback, handle });
        return handle;
      },
      clearTimer(handle) {
        const index = timers.findIndex((timer) => timer.handle === handle);
        if (index >= 0) timers.splice(index, 1);
      },
      advance(ms) {
        now += ms;
        for (const timer of timers.filter((candidate) => candidate.at <= now)) {
          timers.splice(timers.indexOf(timer), 1);
          timer.callback();
        }
      },
    };
  }
  const thinking: AgentActivity = { phase: "thinking" };
  const tool = (toolName: string): AgentActivity => ({ phase: "tool", toolName });

  test("publishes the first phase at once and never repeats the published one", () => {
    const clock = fakeClock();
    const published: AgentActivity[] = [];
    const throttle = createAgentActivityThrottle((activity) => published.push(activity), 250, clock);
    throttle.observe(thinking);
    for (let i = 0; i < 50; i++) {
      clock.advance(10);
      throttle.observe(thinking);
    }
    expect(published).toEqual([thinking]);
  });

  test("holds only the latest change inside the window and publishes it when the window ends", () => {
    const clock = fakeClock();
    const published: AgentActivity[] = [];
    const throttle = createAgentActivityThrottle((activity) => published.push(activity), 250, clock);
    throttle.observe(thinking);
    clock.advance(50);
    throttle.observe(tool("Read"));
    clock.advance(50);
    throttle.observe(tool("Write"));
    expect(published).toEqual([thinking]);
    clock.advance(150);
    expect(published).toEqual([thinking, tool("Write")]);
    // A later change after a quiet window goes out at once.
    clock.advance(400);
    throttle.observe(thinking);
    expect(published).toEqual([thinking, tool("Write"), thinking]);
  });

  test("a change that returns to the published phase inside the window sends nothing", () => {
    const clock = fakeClock();
    const published: AgentActivity[] = [];
    const throttle = createAgentActivityThrottle((activity) => published.push(activity), 250, clock);
    throttle.observe(thinking);
    clock.advance(20);
    throttle.observe(tool("Bash"));
    clock.advance(20);
    throttle.observe(thinking);
    clock.advance(500);
    expect(published).toEqual([thinking]);
  });

  test("flush publishes a held change now; cancel drops it", () => {
    const clock = fakeClock();
    const flushed: AgentActivity[] = [];
    const flushing = createAgentActivityThrottle((activity) => flushed.push(activity), 250, clock);
    flushing.observe(thinking);
    flushing.observe(tool("Grep"));
    flushing.flush();
    expect(flushed).toEqual([thinking, tool("Grep")]);
    clock.advance(1_000);
    expect(flushed).toEqual([thinking, tool("Grep")]);

    const cancelled: AgentActivity[] = [];
    const cancelling = createAgentActivityThrottle((activity) => cancelled.push(activity), 250, clock);
    cancelling.observe(thinking);
    cancelling.observe(tool("Grep"));
    cancelling.cancel();
    clock.advance(1_000);
    expect(cancelled).toEqual([thinking]);
    // Cancel is final: a phase observed after an abort, or a later flush, publishes nothing.
    cancelling.observe(tool("Write"));
    clock.advance(1_000);
    cancelling.flush();
    expect(cancelled).toEqual([thinking]);
  });
});
