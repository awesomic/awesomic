import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtemp, readdir, rm, utimes } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createBrokeredMediaLedger } from "@/monitoring/brokered-media-ledger.ts";
import { handleOpenRouterProxy, type ProxyDeps } from "../handler.ts";
import {
  createMediaRequestReplayStore,
  MEDIA_REPLAY_MAX_ENTRY_BYTES,
  type MediaReplayScope,
  type MediaRequestReplayStore,
} from "../media-request-replay.ts";
import {
  MEDIA_REQUEST_IN_PROGRESS,
  MEDIA_REQUEST_INVALID_KEY,
  MEDIA_REQUEST_KEY_HEADER,
  MEDIA_REQUEST_KEY_HELD_HEADER,
  MEDIA_REQUEST_REPLAY_METHOD,
  MEDIA_REQUEST_REPLAYED_HEADER,
  MEDIA_REQUEST_RESULT_EXPIRED,
} from "../media-request-replay-contract.ts";
import { issueSandboxToken, revokeSandboxToken } from "../tokens.ts";

const SESSION_A = "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeee01";
const SESSION_B = "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeee02";
const TURN_A = "11111111-2222-4333-8444-555555555551";
const TURN_B = "11111111-2222-4333-8444-555555555552";
const IMAGE_MODEL = "google/gemini-3-pro-image";
const VIDEO_MODEL = "google/veo-3.1-lite";
const LOGICAL_REQUEST = "0b0e6c2a-5d3f-4c8e-9a51-7f2d3e4b5c6d";

/** The slice of Redis the ledger and the replay store use, in memory. */
export function fakeRedis() {
  const values = new Map<string, string>();
  const lists = new Map<string, string[]>();
  return {
    values,
    lists,
    async get(key: string) {
      return values.get(key) ?? null;
    },
    async set(key: string, value: string, ...args: unknown[]) {
      if (args.includes("NX") && values.has(key)) return null;
      values.set(key, value);
      return "OK";
    },
    async rpush(key: string, value: string) {
      const list = lists.get(key) ?? [];
      list.push(value);
      lists.set(key, list);
      return list.length;
    },
    async expire() {
      return 1;
    },
    async eval(script: string, _keys: number, key: string, arg?: string) {
      if (script.includes("LRANGE")) {
        const list = lists.get(key) ?? [];
        lists.delete(key);
        return list;
      }
      if (values.get(key) === arg) {
        values.delete(key);
        return 1;
      }
      return 0;
    },
  };
}

type FakeRedis = ReturnType<typeof fakeRedis>;

const imageBody = {
  model: IMAGE_MODEL,
  choices: [{ message: { images: [{ image_url: { url: `data:image/png;base64,${"A".repeat(200_000)}` } }] } }],
  usage: { prompt_tokens: 24, completion_tokens: 0, cost: 0.04 },
};

let directory: string;
let redis: FakeRedis;
let store: MediaRequestReplayStore;
let upstreamCalls: Request[];
const tokens: string[] = [];

beforeEach(async () => {
  directory = await mkdtemp(join(tmpdir(), "media-replay-"));
  redis = fakeRedis();
  store = createMediaRequestReplayStore({ redis: redis as never, directory, pendingWaitMs: 200 });
  upstreamCalls = [];
});

afterEach(async () => {
  for (const token of tokens.splice(0)) await revokeSandboxToken(token);
  await rm(directory, { recursive: true, force: true });
});

function token(session = SESSION_A, turn = TURN_A, sandbox = "sandbox-replay"): string {
  const issued = issueSandboxToken(sandbox, session, "openrouter.image", turn);
  tokens.push(issued);
  return issued;
}

function deps(upstream: () => Response | Promise<Response>): ProxyDeps {
  const ledger = createBrokeredMediaLedger(redis as never);
  return {
    upstreamFetch: async (req) => {
      upstreamCalls.push(req);
      return upstream();
    },
    getApiKey: () => "real-upstream-key",
    admitSandboxLlmRequest: async () => true,
    resolveOpenRouterMediaPolicy: async () => ({ kind: "standard", videoAllowed: true }),
    admitOpenRouterImageRequest: async () => ({ admitted: true }),
    observeBrokeredMediaSpend: ({ sessionId, turnId, charge }) => void ledger.append({ sessionId, turnId, charge }),
    mediaRequestReplay: store,
    openRouterImageModelIds: [IMAGE_MODEL],
    openRouterVideoModelIds: [VIDEO_MODEL],
  };
}

function imageRequest(sandboxToken: string, key: string | null = LOGICAL_REQUEST): Request {
  return new Request("https://worker.example.com/proxy/openrouter/api/v1/chat/completions", {
    method: "POST",
    headers: {
      Authorization: `Bearer ${sandboxToken}`,
      "Content-Type": "application/json",
      ...(key === null ? {} : { [MEDIA_REQUEST_KEY_HEADER]: key }),
    },
    body: JSON.stringify({ model: IMAGE_MODEL, modalities: ["image", "text"], messages: [] }),
  });
}

/** The client asking for a lost answer again: same path and key, no body. */
function replayRequest(sandboxToken: string, key: string | null = LOGICAL_REQUEST, path = "chat/completions"): Request {
  return new Request(`https://worker.example.com/proxy/openrouter/api/v1/${path}`, {
    method: MEDIA_REQUEST_REPLAY_METHOD,
    headers: {
      Authorization: `Bearer ${sandboxToken}`,
      ...(key === null ? {} : { [MEDIA_REQUEST_KEY_HEADER]: key }),
    },
  });
}

/** A 2xx answer whose upstream body breaks after its first bytes. */
function brokenAfterHeaders(): Response {
  let sent = false;
  const body = new ReadableStream<Uint8Array>({
    async pull(controller) {
      if (sent) return controller.error(Object.assign(new Error("upstream reset"), { code: "ECONNRESET" }));
      sent = true;
      controller.enqueue(new TextEncoder().encode('{"model":"'));
    },
  });
  return new Response(body, { status: 200, headers: { "Content-Type": "application/json" } });
}

/** Streams the JSON in small, spaced chunks, as a multi-MB provider answer arrives. */
function jsonResponse(payload: unknown, status = 200): Response {
  const bytes = new TextEncoder().encode(JSON.stringify(payload));
  const chunkSize = Math.max(1, Math.ceil(bytes.byteLength / 8));
  let offset = 0;
  const body = new ReadableStream<Uint8Array>({
    async pull(controller) {
      if (offset >= bytes.byteLength) return controller.close();
      await Bun.sleep(1);
      controller.enqueue(bytes.slice(offset, offset + chunkSize));
      offset += chunkSize;
    },
  });
  return new Response(body, { status, headers: { "Content-Type": "application/json" } });
}

/** Image charges the ledger holds for one session. */
function charges(session = SESSION_A): unknown[] {
  return (redis.lists.get(`mcp:media-spend:v1:${session}`) ?? []).map((entry) => JSON.parse(entry));
}

/** The host settles its branch of the response in the background; wait for its marker. */
async function settled(): Promise<void> {
  for (let i = 0; i < 200; i++) {
    const markers = [...redis.values.entries()].filter(([key]) => key.startsWith("media-request-replay:v1:"));
    if (markers.length > 0 && markers.every(([, value]) => !value.includes('"pending"'))) return;
    await Bun.sleep(5);
  }
  throw new Error("replay marker never settled");
}

/** What the sandbox sees when the edge cuts the response: a few bytes, then nothing. */
async function dropAfterFirstChunk(response: Response): Promise<void> {
  const reader = response.body?.getReader();
  await reader?.read();
  await reader?.cancel();
}

describe("keyed media request replay", () => {
  test("a dropped image response and its retry make one upstream call and one charge", async () => {
    const sandboxToken = token();
    const first = await handleOpenRouterProxy(
      imageRequest(sandboxToken),
      deps(() => jsonResponse(imageBody)),
    );
    expect(first.status).toBe(200);
    await dropAfterFirstChunk(first);
    await settled();

    const retry = await handleOpenRouterProxy(
      replayRequest(sandboxToken),
      deps(() => jsonResponse(imageBody)),
    );

    expect(retry.status).toBe(200);
    expect(retry.headers.get(MEDIA_REQUEST_REPLAYED_HEADER)).toBe("1");
    expect(await retry.json()).toEqual(imageBody);
    expect(upstreamCalls).toHaveLength(1);
    expect(charges()).toHaveLength(1);
    expect(charges()[0]).toMatchObject({ turnId: TURN_A, charge: { kind: "image_gen", costUsd: 0.04 } });
  });

  test("an image answered with usage: null is still kept: its replay request gets the image, not a second call", async () => {
    const sandboxToken = token();
    const unpriced = { ...imageBody, usage: null };
    const first = await handleOpenRouterProxy(
      imageRequest(sandboxToken),
      deps(() => jsonResponse(unpriced)),
    );
    expect(first.headers.get(MEDIA_REQUEST_KEY_HELD_HEADER)).toBe("1");
    await dropAfterFirstChunk(first);
    await settled();

    for (const retryRequest of [replayRequest(sandboxToken), imageRequest(sandboxToken)]) {
      const retry = await handleOpenRouterProxy(
        retryRequest,
        deps(() => jsonResponse(unpriced)),
      );
      expect(retry.status).toBe(200);
      expect(retry.headers.get(MEDIA_REQUEST_REPLAYED_HEADER)).toBe("1");
      expect(await retry.json()).toEqual(unpriced);
    }
    expect(upstreamCalls).toHaveLength(1);
  });

  test("an upstream answer that breaks after its key-held headers is never sent upstream again", async () => {
    const sandboxToken = token();
    const first = await handleOpenRouterProxy(imageRequest(sandboxToken), deps(brokenAfterHeaders));
    expect(first.headers.get(MEDIA_REQUEST_KEY_HELD_HEADER)).toBe("1");
    await first.text().catch(() => undefined);
    await settled();

    for (const retryRequest of [replayRequest(sandboxToken), imageRequest(sandboxToken)]) {
      const retry = await handleOpenRouterProxy(
        retryRequest,
        deps(() => jsonResponse(imageBody)),
      );
      expect(retry.status).toBe(410);
      expect(await retry.json()).toEqual({ error: { code: MEDIA_REQUEST_RESULT_EXPIRED } });
    }
    expect(upstreamCalls).toHaveLength(1);
  });

  test("an upstream that drops the connection after taking the request is never called again for that key", async () => {
    const sandboxToken = token();
    const reset = () => Promise.reject(Object.assign(new Error("socket closed"), { code: "ECONNRESET" }));
    // Answered at once, not with a 500 the client would retry as a new request, and logged.
    const warnings: Record<string, unknown>[] = [];
    const logger = { warn: (_message: string, fields?: Record<string, unknown>) => void warnings.push(fields ?? {}) };
    const first = await handleOpenRouterProxy(imageRequest(sandboxToken), { ...deps(reset), logger });
    expect(warnings).toContainEqual(
      expect.objectContaining({
        event: "sandbox_proxy_upstream_failure",
        error_code: "ECONNRESET",
        media_replay: "kept_without_copy",
      }),
    );
    expect(first.status).toBe(410);
    expect(await first.json()).toEqual({ error: { code: MEDIA_REQUEST_RESULT_EXPIRED } });

    const retry = await handleOpenRouterProxy(
      imageRequest(sandboxToken),
      deps(() => jsonResponse(imageBody)),
    );
    expect(retry.status).toBe(410);
    expect(await retry.json()).toEqual({ error: { code: MEDIA_REQUEST_RESULT_EXPIRED } });
    expect(upstreamCalls).toHaveLength(1);
  });

  test("an upstream that refused the connection was never sent anything: the same key may try again", async () => {
    const sandboxToken = token();
    const refused = () => Promise.reject(Object.assign(new Error("refused"), { code: "ConnectionRefused" }));
    await expect(handleOpenRouterProxy(imageRequest(sandboxToken), deps(refused))).rejects.toThrow("refused");

    const retry = await handleOpenRouterProxy(
      imageRequest(sandboxToken),
      deps(() => jsonResponse(imageBody)),
    );
    expect(retry.status).toBe(200);
    await retry.text();
    await settled();
    expect(upstreamCalls).toHaveLength(2);
  });

  test("a replay request for a key the broker does not hold is refused and never sent upstream", async () => {
    const sandboxToken = token();
    const retry = await handleOpenRouterProxy(
      replayRequest(sandboxToken),
      deps(() => jsonResponse(imageBody)),
    );
    expect(retry.status).toBe(410);
    expect(await retry.json()).toEqual({ error: { code: MEDIA_REQUEST_RESULT_EXPIRED } });

    const withoutStore = await handleOpenRouterProxy(replayRequest(sandboxToken), {
      ...deps(() => jsonResponse(imageBody)),
      mediaRequestReplay: undefined,
    });
    expect(withoutStore.status).toBe(410);
    expect(upstreamCalls).toHaveLength(0);
  });

  test("a broker that ignores the key (every version before this contract) refuses a replay request before the upstream", async () => {
    // An old broker never reads the key header, so it sees the replay request
    // as a bare GET on a create path; its media validator refuses that method.
    for (const path of ["chat/completions", "images", "videos"]) {
      const response = await handleOpenRouterProxy(
        replayRequest(token(), null, path),
        deps(() => jsonResponse(imageBody)),
      );
      expect(response.status).toBe(403);
    }
    expect(upstreamCalls).toHaveLength(0);
  });

  test("never sends the request key upstream", async () => {
    const response = await handleOpenRouterProxy(
      imageRequest(token()),
      deps(() => jsonResponse(imageBody)),
    );
    await response.text();
    await settled();
    expect(upstreamCalls[0]?.headers.get(MEDIA_REQUEST_KEY_HEADER)).toBeNull();
  });

  test("another chat or another turn sending the same key never reads the kept result", async () => {
    const owner = await handleOpenRouterProxy(
      imageRequest(token()),
      deps(() => jsonResponse(imageBody)),
    );
    await owner.text();
    await settled();

    const otherChat = await handleOpenRouterProxy(
      imageRequest(token(SESSION_B, TURN_A, "sandbox-other")),
      deps(() => jsonResponse({ ...imageBody, usage: { cost: 0.05 } })),
    );
    const otherTurn = await handleOpenRouterProxy(
      imageRequest(token(SESSION_A, TURN_B)),
      deps(() => jsonResponse({ ...imageBody, usage: { cost: 0.06 } })),
    );

    expect(otherChat.headers.get(MEDIA_REQUEST_REPLAYED_HEADER)).toBeNull();
    expect(otherTurn.headers.get(MEDIA_REQUEST_REPLAYED_HEADER)).toBeNull();
    expect(((await otherChat.json()) as { usage: { cost: number } }).usage.cost).toBe(0.05);
    expect(((await otherTurn.json()) as { usage: { cost: number } }).usage.cost).toBe(0.06);
    expect(upstreamCalls).toHaveLength(3);
    await settled();
  });

  test("a retry after the kept copy is gone is refused, because the key was already paid for", async () => {
    const sandboxToken = token();
    const first = await handleOpenRouterProxy(
      imageRequest(sandboxToken),
      deps(() => jsonResponse(imageBody)),
    );
    await dropAfterFirstChunk(first);
    await settled();
    for (const name of await readdir(directory)) await rm(join(directory, name));

    const retry = await handleOpenRouterProxy(
      imageRequest(sandboxToken),
      deps(() => jsonResponse(imageBody)),
    );

    expect(retry.status).toBe(410);
    expect(await retry.json()).toEqual({ error: { code: MEDIA_REQUEST_RESULT_EXPIRED } });
    expect(upstreamCalls).toHaveLength(1);
    expect(charges()).toHaveLength(1);
  });

  test("a retry after an attempt that was not paid for is an ordinary paid attempt", async () => {
    const sandboxToken = token();
    const failed = await handleOpenRouterProxy(
      imageRequest(sandboxToken),
      deps(() => jsonResponse({ error: { message: "provider overloaded" } }, 503)),
    );
    expect(failed.status).toBe(503);
    await failed.text();
    // A 200 answer without a generation (OpenRouter's error envelope) is not paid either.
    const envelope = await handleOpenRouterProxy(
      imageRequest(sandboxToken),
      deps(() => jsonResponse({ error: { code: 502, message: "upstream" } })),
    );
    await envelope.text();
    await Bun.sleep(20);

    const retry = await handleOpenRouterProxy(
      imageRequest(sandboxToken),
      deps(() => jsonResponse(imageBody)),
    );

    expect(retry.status).toBe(200);
    expect(retry.headers.get(MEDIA_REQUEST_REPLAYED_HEADER)).toBeNull();
    await retry.text();
    await settled();
    expect(upstreamCalls).toHaveLength(3);
    expect(charges()).toHaveLength(1);
  });

  test("a retry while the first attempt still runs waits, then answers in-progress without a second call", async () => {
    const sandboxToken = token();
    let finishUpstream: (response: Response) => void = () => undefined;
    const running = handleOpenRouterProxy(
      imageRequest(sandboxToken),
      deps(() => new Promise<Response>((resolve) => (finishUpstream = resolve))),
    );
    await Bun.sleep(20);

    const retry = await handleOpenRouterProxy(
      imageRequest(sandboxToken),
      deps(() => jsonResponse(imageBody)),
    );
    expect(retry.status).toBe(409);
    expect(await retry.json()).toEqual({ error: { code: MEDIA_REQUEST_IN_PROGRESS } });
    expect(upstreamCalls).toHaveLength(1);

    finishUpstream(jsonResponse(imageBody));
    await dropAfterFirstChunk(await running);
    await settled();
    const replayed = await handleOpenRouterProxy(
      imageRequest(sandboxToken),
      deps(() => jsonResponse(imageBody)),
    );
    expect(replayed.headers.get(MEDIA_REQUEST_REPLAYED_HEADER)).toBe("1");
    expect(upstreamCalls).toHaveLength(1);
    expect(charges()).toHaveLength(1);
  });

  test("a key that is not a UUID is rejected before any upstream work", async () => {
    const response = await handleOpenRouterProxy(
      imageRequest(token(), "../../etc/passwd"),
      deps(() => jsonResponse(imageBody)),
    );
    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({ error: { code: MEDIA_REQUEST_INVALID_KEY } });
    expect(upstreamCalls).toHaveLength(0);
  });

  test("an unkeyed request keeps today's behavior: no marker, a fresh charge identity each time", async () => {
    const sandboxToken = token();
    for (let i = 0; i < 2; i++) {
      const response = await handleOpenRouterProxy(
        imageRequest(sandboxToken, null),
        deps(() => jsonResponse(imageBody)),
      );
      await response.text();
    }
    await Bun.sleep(20);
    expect(upstreamCalls).toHaveLength(2);
    expect(charges()).toHaveLength(2);
    expect([...redis.values.keys()].some((key) => key.startsWith("media-request-replay:"))).toBe(false);
  });

  test("a dropped video submit and its retry start one provider job", async () => {
    const sandboxToken = token();
    const submit = () =>
      new Request("https://worker.example.com/proxy/openrouter/api/v1/videos", {
        method: "POST",
        headers: {
          Authorization: `Bearer ${sandboxToken}`,
          "Content-Type": "application/json",
          [MEDIA_REQUEST_KEY_HEADER]: LOGICAL_REQUEST,
        },
        body: JSON.stringify({ model: VIDEO_MODEL, prompt: "a flower opening" }),
      });
    const job = { id: "job-1", polling_url: "videos/job-1", status: "queued" };
    const first = await handleOpenRouterProxy(
      submit(),
      deps(() => jsonResponse(job)),
    );
    await dropAfterFirstChunk(first);
    await settled();

    const retry = await handleOpenRouterProxy(
      replayRequest(sandboxToken, LOGICAL_REQUEST, "videos"),
      deps(() => jsonResponse({ ...job, id: "job-2" })),
    );

    expect(await retry.json()).toEqual(job);
    expect(upstreamCalls).toHaveLength(1);
  });

  test("a video submit whose upstream answer breaks after its headers is never submitted again", async () => {
    const sandboxToken = token();
    const submit = new Request("https://worker.example.com/proxy/openrouter/api/v1/videos", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${sandboxToken}`,
        "Content-Type": "application/json",
        [MEDIA_REQUEST_KEY_HEADER]: LOGICAL_REQUEST,
      },
      body: JSON.stringify({ model: VIDEO_MODEL, prompt: "a flower opening" }),
    });
    const first = await handleOpenRouterProxy(submit, deps(brokenAfterHeaders));
    await first.text().catch(() => undefined);
    await settled();

    const retry = await handleOpenRouterProxy(
      replayRequest(sandboxToken, LOGICAL_REQUEST, "videos"),
      deps(() => jsonResponse({ id: "job-2", polling_url: "videos/job-2", status: "queued" })),
    );
    expect(retry.status).toBe(410);
    expect(upstreamCalls).toHaveLength(1);
  });
});

describe("kept bytes are bounded", () => {
  const scope = (requestKey: string): MediaReplayScope => ({
    sandboxName: "sandbox-bounds",
    sessionId: SESSION_A,
    turnId: TURN_A,
    requestKey,
  });
  const FIRST = "1b0e6c2a-5d3f-4c8e-9a51-7f2d3e4b5c6d";
  const SECOND = "2b0e6c2a-5d3f-4c8e-9a51-7f2d3e4b5c6d";
  const sixteenMinutesAgo = () => new Date(Date.now() - 16 * 60 * 1000);

  async function keep(requestKey: string, body: Uint8Array): Promise<void> {
    const lease = await store.claim(scope(requestKey));
    await lease?.complete({ body, contentType: "application/json" });
  }

  test("a result over the per-entry cap is not kept, and its retry is refused rather than paid again", async () => {
    await keep(FIRST, new Uint8Array(MEDIA_REPLAY_MAX_ENTRY_BYTES + 1));
    expect(await readdir(directory)).toEqual([]);
    expect(await store.lookup(scope(FIRST))).toEqual({ kind: "expired" });
  });

  test("a kept copy older than its window is not served", async () => {
    await keep(FIRST, new TextEncoder().encode("{}"));
    const [name] = await readdir(directory);
    await utimes(join(directory, name as string), sixteenMinutesAgo(), sixteenMinutesAgo());
    expect(await store.lookup(scope(FIRST))).toEqual({ kind: "expired" });
  });

  test("the next write removes copies past their window", async () => {
    await keep(FIRST, new TextEncoder().encode("{}"));
    const [old] = await readdir(directory);
    await utimes(join(directory, old as string), sixteenMinutesAgo(), sixteenMinutesAgo());
    await keep(SECOND, new TextEncoder().encode("{}"));
    const left = await readdir(directory);
    expect(left).toHaveLength(1);
    expect(left).not.toContain(old);
    expect((await store.lookup(scope(SECOND))).kind).toBe("replay");
  });
});
