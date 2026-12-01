import { describe, expect, it } from "bun:test";
import type { ObservedLlmUsage } from "../usage-capture.ts";
import { wrapResponseWithSettledUsageCapture } from "../usage-capture.ts";

const enc = new TextEncoder();
const tick = () => new Promise((r) => setTimeout(r, 15));

/** One anthropic SSE `data:` line carrying model + usage, newline-terminated so the
 *  scanner parses it as soon as it is observed. */
function usageLine(inputTokens: number, outputTokens: number): string {
  return `data: ${JSON.stringify({
    type: "message_delta",
    model: "claude-sonnet-4-5",
    usage: {
      input_tokens: inputTokens,
      output_tokens: outputTokens,
      cache_creation_input_tokens: 0,
      cache_read_input_tokens: 0,
    },
  })}\n`;
}

function sseResponse(fill: (c: ReadableStreamDefaultController<Uint8Array>) => void): Response {
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      fill(controller);
    },
  });
  return new Response(body, { status: 200, headers: { "content-type": "text/event-stream" } });
}

function collect() {
  const state = {
    settled: null as ObservedLlmUsage | null,
    aborted: false,
    abortedUsage: null as ObservedLlmUsage | null,
  };
  const handlers = {
    onSettled: (u: ObservedLlmUsage) => {
      state.settled = u;
    },
    onAborted: (u: ObservedLlmUsage | null) => {
      state.aborted = true;
      state.abortedUsage = u;
    },
  };
  return { state, handlers };
}

describe("wrapResponseWithSettledUsageCapture", () => {
  it("a clean stream end settles the observed usage", async () => {
    const { state, handlers } = collect();
    const resp = sseResponse((c) => {
      c.enqueue(enc.encode(usageLine(3171, 4)));
      c.close();
    });
    const wrapped = wrapResponseWithSettledUsageCapture(resp, "anthropic", handlers);
    expect(await wrapped.text()).toContain("input_tokens");
    await tick();
    expect(state.settled?.inputTokens).toBe(3171);
    expect(state.settled?.outputTokens).toBe(4);
    expect(state.aborted).toBe(false);
  });

  it("a client disconnect mid-stream settles whatever usage was observed (not zero)", async () => {
    const { state, handlers } = collect();
    const ac = new AbortController();
    const resp = sseResponse((c) => {
      // anthropic streams input in message_start before output; then the stream stays open.
      c.enqueue(enc.encode(usageLine(3171, 1)));
    });
    const wrapped = wrapResponseWithSettledUsageCapture(resp, "anthropic", handlers, ac.signal);
    const reader = wrapped.body?.getReader();
    await reader?.read();
    await tick(); // let the observation branch parse the streamed usage
    ac.abort();
    await tick();
    expect(state.aborted).toBe(true);
    expect(state.abortedUsage?.inputTokens).toBe(3171);
    expect(state.settled).toBeNull();
  });

  it("an upstream error mid-stream routes to onAborted", async () => {
    const { state, handlers } = collect();
    const resp = sseResponse((c) => {
      c.enqueue(enc.encode(usageLine(500, 1)));
      setTimeout(() => c.error(new Error("upstream boom")), 5);
    });
    const wrapped = wrapResponseWithSettledUsageCapture(resp, "anthropic", handlers);
    const reader = wrapped.body?.getReader();
    try {
      while (reader) {
        const { done } = await reader.read();
        if (done) break;
      }
    } catch {
      // client sees the upstream error — expected.
    }
    await tick();
    expect(state.aborted).toBe(true);
    expect(state.settled).toBeNull();
  });

  it("a clean end that parsed no usage routes to onAborted(null) — a real turn is never billed as zero", async () => {
    const { state, handlers } = collect();
    const resp = sseResponse((c) => {
      c.enqueue(enc.encode('data: {"type":"ping"}\n'));
      c.close();
    });
    const wrapped = wrapResponseWithSettledUsageCapture(resp, "anthropic", handlers);
    await wrapped.text();
    await tick();
    expect(state.settled).toBeNull();
    expect(state.aborted).toBe(true);
    expect(state.abortedUsage).toBeNull();
  });

  it("settles exactly once — a post-completion abort is a no-op", async () => {
    let settledCount = 0;
    let abortedCount = 0;
    const ac = new AbortController();
    const resp = sseResponse((c) => {
      c.enqueue(enc.encode(usageLine(10, 2)));
      c.close();
    });
    const wrapped = wrapResponseWithSettledUsageCapture(
      resp,
      "anthropic",
      {
        onSettled: () => {
          settledCount += 1;
        },
        onAborted: () => {
          abortedCount += 1;
        },
      },
      ac.signal,
    );
    await wrapped.text();
    await tick();
    ac.abort(); // client went away only after the full response — must not re-settle
    await tick();
    expect(settledCount).toBe(1);
    expect(abortedCount).toBe(0);
  });

  it("passes a non-ok / bodyless response through untouched", () => {
    const { handlers } = collect();
    const err = new Response("nope", { status: 500 });
    expect(wrapResponseWithSettledUsageCapture(err, "anthropic", handlers)).toBe(err);
  });
});
