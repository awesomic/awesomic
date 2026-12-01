import { afterEach, beforeEach, expect, mock, test } from "bun:test";
import {
  MEDIA_REQUEST_IN_PROGRESS,
  MEDIA_REQUEST_KEY_HEADER,
  MEDIA_REQUEST_KEY_HELD_HEADER,
  MEDIA_REQUEST_REPLAY_METHOD,
  MEDIA_REQUEST_RESULT_EXPIRED,
} from "../../../sandbox/proxy/media-request-replay-contract.ts";
import { editImage, generateImage, IMAGE_RESULT_EXPIRED_ERROR, type OpenRouterConfig } from "../openrouter-client.ts";

const BROKERED: OpenRouterConfig = {
  apiKey: "sbx_token",
  model: "google/gemini-3-pro-image",
  timeoutMs: 5_000,
  baseUrl: "https://studio.example.com/proxy/openrouter/api/v1",
  initialDelayMs: 0,
};
const DIRECT: OpenRouterConfig = { ...BROKERED, apiKey: "or-key", baseUrl: "https://openrouter.ai/api/v1" };

const IMAGE = {
  model: "google/gemini-3-pro-image",
  choices: [{ message: { images: [{ type: "image_url", image_url: { url: "data:image/png;base64,AAAA" } }] } }],
  usage: { prompt_tokens: 1, completion_tokens: 0, total_tokens: 1, cost: 0.04 },
};

function connectionReset(): Error {
  return Object.assign(new TypeError("The socket connection was closed unexpectedly."), { code: "ECONNRESET" });
}

/** The broker confirmed it holds the key, then the answer was cut mid-body. */
function heldThenCut(): Response {
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(new TextEncoder().encode('{"model":'));
    },
    pull(controller) {
      controller.error(connectionReset());
    },
  });
  return new Response(body, {
    status: 200,
    headers: { "Content-Type": "application/json", [MEDIA_REQUEST_KEY_HELD_HEADER]: "1" },
  });
}

/** The same cut from a broker that never confirmed the key (an old or rolled-back broker). */
function unheldThenCut(): Response {
  const response = heldThenCut();
  const headers = new Headers(response.headers);
  headers.delete(MEDIA_REQUEST_KEY_HELD_HEADER);
  return new Response(response.body, { status: 200, headers });
}

const json = (payload: unknown, status = 200) =>
  new Response(JSON.stringify(payload), { status, headers: { "Content-Type": "application/json" } });

let originalFetch: typeof globalThis.fetch;
let keys: (string | null)[];
let methods: (string | undefined)[];
let bodies: unknown[];

beforeEach(() => {
  originalFetch = globalThis.fetch;
  keys = [];
  methods = [];
  bodies = [];
});

afterEach(() => {
  globalThis.fetch = originalFetch;
});

function answer(...answers: ((init?: RequestInit) => Response)[]): void {
  globalThis.fetch = mock(async (_url: string | URL | Request, init?: RequestInit) => {
    keys.push(new Headers(init?.headers).get(MEDIA_REQUEST_KEY_HEADER));
    methods.push(init?.method);
    bodies.push(init?.body);
    const next = answers.shift();
    if (!next) throw new Error("unexpected extra request");
    return next(init);
  }) as unknown as typeof globalThis.fetch;
}

const params = { prompt: "a lighthouse", aspect_ratio: "1:1" } as Parameters<typeof generateImage>[0];

test("an answer lost after the broker confirmed the key is asked for again with a bodiless replay request, same key", async () => {
  answer(heldThenCut, () => json(IMAGE));

  const result = await generateImage(params, BROKERED);

  expect(result.image_data).toBe("data:image/png;base64,AAAA");
  expect(keys).toHaveLength(2);
  expect(keys[0]).toMatch(/^[0-9a-f-]{36}$/);
  expect(keys[1]).toBe(keys[0]);
  expect(methods).toEqual(["POST", MEDIA_REQUEST_REPLAY_METHOD]);
  expect(bodies[1]).toBeUndefined();
});

test("a client timeout while a held answer is still arriving is followed by a replay request, never a second post", async () => {
  // Headers arrive at once; the body never does, until the client's timeout aborts it (as fetch does).
  const stalled = (init?: RequestInit) =>
    new Response(
      new ReadableStream<Uint8Array>({
        start(controller) {
          init?.signal?.addEventListener("abort", () =>
            controller.error(new DOMException("The operation was aborted.", "AbortError")),
          );
        },
      }),
      { status: 200, headers: { "Content-Type": "application/json", [MEDIA_REQUEST_KEY_HELD_HEADER]: "1" } },
    );
  answer(stalled, () => json(IMAGE));

  const result = await generateImage(params, { ...BROKERED, timeoutMs: 50 });

  expect(result.image_data).toBe("data:image/png;base64,AAAA");
  expect(methods).toEqual(["POST", MEDIA_REQUEST_REPLAY_METHOD]);
  expect(keys[1]).toBe(keys[0]);
});

test("a busy or briefly unavailable broker is asked again with a replay request, not given up on", async () => {
  answer(
    heldThenCut,
    () => json({ error: { code: "MEDIA_REPLAY_UNAVAILABLE" } }, 503),
    () => json(IMAGE),
  );
  const result = await generateImage(params, BROKERED);
  expect(result.image_data).toBe("data:image/png;base64,AAAA");
  expect(methods).toEqual(["POST", MEDIA_REQUEST_REPLAY_METHOD, MEDIA_REQUEST_REPLAY_METHOD]);
});

test("a brokered request that timed out before any answer is asked for again only with replay requests", async () => {
  const timedOut = () => {
    throw new DOMException("The operation was aborted.", "AbortError");
  };
  const inProgress = () => json({ error: { code: MEDIA_REQUEST_IN_PROGRESS } }, 409);
  const edit = () =>
    editImage(
      { image_url: "data:image/png;base64,AAAA", instruction: "make it blue" } as Parameters<typeof editImage>[0],
      BROKERED,
    );
  for (const run of [() => generateImage(params, BROKERED), edit]) {
    methods = [];
    answer(timedOut, inProgress, () => json(IMAGE));
    const result = await run();
    expect(result.image_data).toBe("data:image/png;base64,AAAA");
    // An older broker behind a later ask refuses a GET; it would have paid for a POST.
    expect(methods).toEqual(["POST", MEDIA_REQUEST_REPLAY_METHOD, MEDIA_REQUEST_REPLAY_METHOD]);
  }
});

test("an in-progress reply to a post switches every later ask to a replay request", async () => {
  answer(
    () => json({ error: { code: MEDIA_REQUEST_IN_PROGRESS } }, 409),
    () => json(IMAGE),
  );
  await generateImage(params, BROKERED);
  expect(methods).toEqual(["POST", MEDIA_REQUEST_REPLAY_METHOD]);
});

test("a direct OpenRouter request that timed out keeps its ordinary retry", async () => {
  answer(
    () => {
      throw new DOMException("The operation was aborted.", "AbortError");
    },
    () => json(IMAGE),
  );
  await generateImage(params, DIRECT);
  expect(methods).toEqual(["POST", "POST"]);
});

test("a replay request a broker without the contract refuses ends honestly and never posts the image again", async () => {
  answer(heldThenCut, () => new Response("media method or path not allowed", { status: 403 }));
  await expect(generateImage(params, BROKERED)).rejects.toThrow(IMAGE_RESULT_EXPIRED_ERROR);
  expect(methods).toEqual(["POST", MEDIA_REQUEST_REPLAY_METHOD]);
});

test("two logical requests carry two different keys", async () => {
  answer(
    () => json(IMAGE),
    () => json(IMAGE),
  );
  await generateImage(params, BROKERED);
  await generateImage(params, BROKERED);
  expect(keys[0]).not.toBe(keys[1]);
});

test("a lost answer the broker never confirmed is not retried: nothing would stop a second charge", async () => {
  answer(unheldThenCut);
  await expect(generateImage(params, BROKERED)).rejects.toThrow("socket connection was closed unexpectedly");
  expect(keys).toHaveLength(1);
});

test("a connection lost before any answer is not retried, through the broker or straight to OpenRouter", async () => {
  for (const config of [BROKERED, DIRECT]) {
    answer(() => {
      throw connectionReset();
    });
    await expect(generateImage(params, config)).rejects.toThrow("socket connection was closed unexpectedly");
  }
  expect(keys).toHaveLength(2);
});

test("an in-progress answer asks the broker again with the same key and does not use up the retry", async () => {
  answer(
    heldThenCut,
    () => json({ error: { code: MEDIA_REQUEST_IN_PROGRESS } }, 409),
    () => json({ error: { code: MEDIA_REQUEST_IN_PROGRESS } }, 409),
    () => json(IMAGE),
  );
  const result = await generateImage(params, BROKERED);
  expect(result.image_data).toBe("data:image/png;base64,AAAA");
  expect(new Set(keys).size).toBe(1);
  expect(methods.slice(1)).toEqual([
    MEDIA_REQUEST_REPLAY_METHOD,
    MEDIA_REQUEST_REPLAY_METHOD,
    MEDIA_REQUEST_REPLAY_METHOD,
  ]);
});

test("an already-paid result whose kept copy expired is reported honestly and never retried", async () => {
  answer(heldThenCut, () => json({ error: { code: MEDIA_REQUEST_RESULT_EXPIRED } }, 410));
  await expect(generateImage(params, BROKERED)).rejects.toThrow(IMAGE_RESULT_EXPIRED_ERROR);
  expect(keys).toHaveLength(2);
});

test("edit_image shares the same keyed retry", async () => {
  answer(heldThenCut, () => json(IMAGE));
  const result = await editImage(
    { image_url: "data:image/png;base64,AAAA", instruction: "make it blue" } as Parameters<typeof editImage>[0],
    BROKERED,
  );
  expect(result.image_data).toBe("data:image/png;base64,AAAA");
  expect(keys[1]).toBe(keys[0]);
  expect(methods).toEqual(["POST", MEDIA_REQUEST_REPLAY_METHOD]);
});
