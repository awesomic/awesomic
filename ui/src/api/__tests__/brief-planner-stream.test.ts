import { afterEach, beforeEach, expect, test } from "bun:test";
import * as v from "valibot";
import { streamPlannerRequest, takeSseFrames } from "../brief-planner-stream";
import { ApiError, setUnauthorizedHandler } from "../client";

/** The planner's event stream (#4710): progress frames, then the request's own answer. */

const originalFetch = globalThis.fetch;

beforeEach(() => {
  Object.defineProperty(globalThis, "localStorage", {
    configurable: true,
    writable: true,
    value: { getItem: () => null, setItem: () => {}, removeItem: () => {} },
  });
});

afterEach(() => {
  globalThis.fetch = originalFetch;
  setUnauthorizedHandler(null);
});

function streamOf(chunks: string[]): void {
  globalThis.fetch = (async () => {
    const encoder = new TextEncoder();
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        for (const chunk of chunks) controller.enqueue(encoder.encode(chunk));
        controller.close();
      },
    });
    return new Response(body, { status: 200, headers: { "Content-Type": "text/event-stream" } });
  }) as unknown as typeof fetch;
}

test("frames split across chunks are read whole", () => {
  const { frames, rest } = takeSseFrames('event: progress\ndata: {"type":"writing"}\n\nevent: res');
  expect(frames).toEqual([{ event: "progress", data: '{"type":"writing"}' }]);
  expect(rest).toBe("event: res");
});

test("progress reaches the listener in order, and the result is read like a JSON answer", async () => {
  streamOf([
    'retry: 3000\n\n:keepalive\n\nevent: progress\ndata: {"type":"thinking","text":"Reading "}\n\n',
    'event: progress\ndata: {"type":"thinking","text":"the request"}\n\nevent: progress\ndata: {"type":"writing"}\n\n',
    'event: result\ndata: {"status":201,"body":{"task_id":"t1","plan_steps":["a"]}}\n\n',
  ]);
  const seen: unknown[] = [];
  const result = await streamPlannerRequest("/tasks/t1/brief/start", {
    schema: v.object({ taskId: v.string(), planSteps: v.array(v.string()) }),
    onProgress: (event) => seen.push(event),
  });
  expect(seen).toEqual([
    { type: "thinking", text: "Reading " },
    { type: "thinking", text: "the request" },
    { type: "writing" },
  ]);
  expect(result).toEqual({ taskId: "t1", planSteps: ["a"] });
});

test("an error result throws the ApiError a plain request would", async () => {
  streamOf(['event: result\ndata: {"status":409,"body":{"message":"This brief changed"}}\n\n']);
  const error = await streamPlannerRequest("/x", { schema: v.unknown() }).catch((caught: unknown) => caught);
  expect(error).toBeInstanceOf(ApiError);
  expect((error as ApiError).status).toBe(409);
});

test("a stream that ends without its result is an error, never a silent success", async () => {
  streamOf(['event: progress\ndata: {"type":"writing"}\n\n']);
  await expect(streamPlannerRequest("/x", { schema: v.unknown() })).rejects.toBeInstanceOf(ApiError);
});

function bytesOf(chunks: Uint8Array[], init?: { status?: number; contentType?: string; seen?: RequestInit[] }): void {
  globalThis.fetch = (async (_url: string, request: RequestInit) => {
    init?.seen?.push(request);
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        for (const chunk of chunks) controller.enqueue(chunk);
        controller.close();
      },
    });
    return new Response(body, {
      status: init?.status ?? 200,
      headers: { "Content-Type": init?.contentType ?? "text/event-stream" },
    });
  }) as unknown as typeof fetch;
}

test("a character split across the last chunks, in a result with no closing blank line, is read whole", async () => {
  const bytes = new TextEncoder().encode('event: result\ndata: {"status":200,"body":{"summary":"Café"}}');
  // "é" is two bytes: cut between them.
  const cut = bytes.length - 4;
  bytesOf([bytes.slice(0, cut), bytes.slice(cut)]);
  const result = await streamPlannerRequest("/x", { schema: v.object({ summary: v.string() }) });
  expect(result).toEqual({ summary: "Café" });
});

test("the body carries the same integrity hash request() sends", async () => {
  const seen: RequestInit[] = [];
  bytesOf([new TextEncoder().encode('event: result\ndata: {"status":200,"body":{}}\n\n')], { seen });
  await streamPlannerRequest("/x", { body: { prompt: "A landing page" }, schema: v.unknown() });
  const headers = seen[0]?.headers as Record<string, string>;
  const expected = Array.from(
    new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(String(seen[0]?.body)))),
  )
    .map((byte) => byte.toString(16).padStart(2, "0"))
    .join("");
  expect(headers["X-Awesomic-Body-SHA256"]).toBe(expected);
});

test("a 401, before the stream or as its result, reports the ended session as request() does", async () => {
  const asked: string[] = [];
  setUnauthorizedHandler(async (path) => {
    asked.push(path);
    return true;
  });
  bytesOf([new TextEncoder().encode('{"error":"Unauthorized"}')], { status: 401, contentType: "application/json" });
  const before = await streamPlannerRequest("/tasks/t1/brief/answer", { schema: v.unknown() }).catch((e: unknown) => e);
  expect((before as ApiError).status).toBe(401);
  expect((before as ApiError).message).toBe("Your session ended. Sign in to continue.");

  bytesOf([new TextEncoder().encode('event: result\ndata: {"status":401,"body":{"error":"Unauthorized"}}\n\n')]);
  const during = await streamPlannerRequest("/tasks/t1/brief/retry", { schema: v.unknown() }).catch((e: unknown) => e);
  expect((during as ApiError).message).toBe("Your session ended. Sign in to continue.");
  expect(asked).toEqual(["/tasks/t1/brief/answer", "/tasks/t1/brief/retry"]);
});
