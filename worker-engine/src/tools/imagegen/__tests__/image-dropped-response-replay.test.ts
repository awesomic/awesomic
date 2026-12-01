// End-to-end reproduction of the production failure: the broker finishes and
// bills a paid image, then the network between the sandbox and the edge cuts
// the response. The imagegen client must still deliver that one image, and the
// host must call the provider and charge the chat exactly once — also when the
// provider reports no usage, and never twice when the retry reaches a broker
// that predates the replay contract (a rollback).

import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Socket, TCPSocketListener } from "bun";
import { createBrokeredMediaLedger } from "@/monitoring/brokered-media-ledger.ts";
import { handleOpenRouterProxy, type ProxyDeps } from "@/sandbox/proxy/handler.ts";
import { createMediaRequestReplayStore } from "@/sandbox/proxy/media-request-replay.ts";
import { MEDIA_REQUEST_KEY_HEADER } from "@/sandbox/proxy/media-request-replay-contract.ts";
import { issueSandboxToken, revokeSandboxToken } from "@/sandbox/proxy/tokens.ts";
import type { AspectRatio } from "@/shared/index.ts";
import { generateImage, IMAGE_RESULT_EXPIRED_ERROR } from "../openrouter-client.ts";

const SESSION = "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeee11";
const TURN = "11111111-2222-4333-8444-555555555511";
const MODEL = "google/gemini-3-pro-image";
const IMAGE_BYTES = "B".repeat(2_000_000);

interface FakeRedis {
  values: Map<string, string>;
  lists: Map<string, string[]>;
}

function fakeRedis() {
  const state: FakeRedis = { values: new Map(), lists: new Map() };
  return {
    state,
    async get(key: string) {
      return state.values.get(key) ?? null;
    },
    async set(key: string, value: string, ...args: unknown[]) {
      if (args.includes("NX") && state.values.has(key)) return null;
      state.values.set(key, value);
      if (key.startsWith("media-request-replay:") && value.includes('"done"')) settledReplay();
      return "OK";
    },
    async rpush(key: string, value: string) {
      const list = state.lists.get(key) ?? [];
      list.push(value);
      state.lists.set(key, list);
      return list.length;
    },
    async expire() {
      return 1;
    },
    async eval(script: string, _keys: number, key: string, arg?: string) {
      if (script.includes("LRANGE")) return state.lists.get(key) ?? [];
      if (state.values.get(key) === arg) state.values.delete(key);
      return 1;
    },
  };
}

/** socket.write may take only part of a chunk; keep the rest until `drain`. */
const backlog = new WeakMap<Socket<unknown>, Uint8Array[]>();
function relay(socket: Socket<unknown>, chunk: Uint8Array): void {
  const queued = backlog.get(socket);
  if (queued?.length) {
    queued.push(new Uint8Array(chunk));
    return;
  }
  const written = socket.write(chunk);
  if (written < chunk.byteLength) backlog.set(socket, [new Uint8Array(chunk.subarray(Math.max(0, written)))]);
}
function drain(socket: Socket<unknown>): void {
  const queued = backlog.get(socket);
  while (queued?.length) {
    const head = queued[0] as Uint8Array;
    const written = socket.write(head);
    if (written < head.byteLength) {
      queued[0] = head.subarray(Math.max(0, written));
      return;
    }
    queued.shift();
  }
}

let directory: string;
let broker: ReturnType<typeof Bun.serve>;
let cutter: TCPSocketListener<unknown>;
let upstreamCalls = 0;
let connections = 0;
let redis: ReturnType<typeof fakeRedis>;
let sandboxToken: string;
let oldBroker: ReturnType<typeof Bun.serve>;
/** Resolves once the host has read the whole provider answer and kept it. */
let upstreamDrained: Promise<void>;
let settledReplay: () => void = () => undefined;
/** What the fake provider reports as usage; `null` is a valid Images API answer. */
let upstreamUsage: unknown;
/** Where the sandbox's retry lands: the same broker, or one that predates the contract. */
let retryLandsOn: "replay-broker" | "old-broker";

beforeEach(async () => {
  directory = await mkdtemp(join(tmpdir(), "image-drop-"));
  redis = fakeRedis();
  upstreamCalls = 0;
  connections = 0;
  sandboxToken = issueSandboxToken("sandbox-drop", SESSION, "openrouter.image", TURN);
  upstreamUsage = { prompt_tokens: 10, completion_tokens: 0, cost: 0.04 };
  retryLandsOn = "replay-broker";
  const ledger = createBrokeredMediaLedger(redis as never);
  upstreamDrained = new Promise((resolve) => (settledReplay = resolve));
  const store = createMediaRequestReplayStore({ redis: redis as never, directory });
  const brokerDeps = (withReplay: boolean): ProxyDeps => ({
    upstreamFetch: async () => {
      upstreamCalls++;
      const body = JSON.stringify({
        model: MODEL,
        choices: [
          {
            message: {
              images: [{ type: "image_url", image_url: { url: `data:image/png;base64,${IMAGE_BYTES}` } }],
            },
          },
        ],
        usage: upstreamUsage,
      });
      return new Response(body, { status: 200, headers: { "Content-Type": "application/json" } });
    },
    getApiKey: () => "real-upstream-key",
    admitSandboxLlmRequest: async () => true,
    resolveOpenRouterMediaPolicy: async () => ({ kind: "standard", videoAllowed: true }),
    admitOpenRouterImageRequest: async () => ({ admitted: true }),
    observeBrokeredMediaSpend: (input) => void ledger.append(input),
    // A broker without the store stands in for any version before the contract.
    mediaRequestReplay: withReplay ? store : undefined,
    openRouterImageModelIds: [MODEL],
  });
  broker = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    idleTimeout: 255,
    fetch: (req) => handleOpenRouterProxy(req, brokerDeps(true)),
  });
  oldBroker = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    idleTimeout: 255,
    // An old broker never reads the key header; strip it so this one cannot either.
    fetch: (req) => {
      const headers = new Headers(req.headers);
      headers.delete(MEDIA_REQUEST_KEY_HEADER);
      return handleOpenRouterProxy(new Request(req, { headers }), brokerDeps(false));
    },
  });

  // Sandbox ↔ edge leg: relays bytes, and on the first connection forwards the
  // response headers and a slice of the body, waits until the broker finished
  // and billed the generation, then resets the sandbox side.
  cutter = Bun.listen<{ upstream?: Socket<unknown>; index: number; relayed: number; cut: boolean }>({
    hostname: "127.0.0.1",
    port: 0,
    socket: {
      async open(client) {
        const index = connections++;
        client.data = { index, relayed: 0, cut: false };
        client.data.upstream = await Bun.connect({
          hostname: "127.0.0.1",
          port: (index > 0 && retryLandsOn === "old-broker" ? oldBroker.port : broker.port) as number,
          socket: {
            data(_upstream, chunk) {
              const state = client.data;
              if (state.cut) return;
              if (state.index === 0 && state.relayed + chunk.byteLength > 64 * 1024) {
                // Headers and the first 64 KB reach the sandbox; the rest never does.
                state.cut = true;
                relay(client, chunk.subarray(0, 64 * 1024 - state.relayed));
                void upstreamDrained.then(() => setTimeout(() => client.terminate(), 50));
                return;
              }
              state.relayed += chunk.byteLength;
              relay(client, chunk);
            },
            drain: (upstream) => drain(upstream),
            close() {
              if (!client.data.cut) client.end();
            },
          },
        });
        const pending = (client.data as { pending?: Uint8Array[] }).pending ?? [];
        for (const chunk of pending) relay(client.data.upstream, chunk);
      },
      data(client, chunk) {
        if (client.data.upstream) relay(client.data.upstream, chunk);
        else {
          const holder = client.data as { pending?: Uint8Array[] };
          holder.pending = [...(holder.pending ?? []), new Uint8Array(chunk)];
        }
      },
      drain: (client) => drain(client),
      close(client) {
        client.data.upstream?.end();
      },
    },
  });
});

afterEach(async () => {
  cutter.stop(true);
  broker.stop(true);
  oldBroker.stop(true);
  await revokeSandboxToken(sandboxToken);
  await rm(directory, { recursive: true, force: true });
});

const generate = () =>
  generateImage(
    { prompt: "a lighthouse at dawn", aspect_ratio: "1:1" as AspectRatio },
    {
      apiKey: sandboxToken,
      model: MODEL,
      baseUrl: `http://127.0.0.1:${cutter.port}/proxy/openrouter/api/v1`,
      timeoutMs: 20_000,
      initialDelayMs: 0,
    },
  );

test("a paid image whose response the network cuts still reaches the agent, paid upstream once and charged once", async () => {
  const result = await generate();

  expect(result.image_data).toContain(IMAGE_BYTES);
  expect(connections).toBe(2);
  expect(upstreamCalls).toBe(1);
  expect(redis.state.lists.get(`mcp:media-spend:v1:${SESSION}`)).toHaveLength(1);
});

test("an image the provider answers with usage: null is delivered on the retry, paid upstream once", async () => {
  upstreamUsage = null;

  const result = await generate();

  expect(result.image_data).toContain(IMAGE_BYTES);
  expect(connections).toBe(2);
  expect(upstreamCalls).toBe(1);
});

test("a retry that lands on a broker without the replay contract is refused, never paid a second time", async () => {
  retryLandsOn = "old-broker";

  await expect(generate()).rejects.toThrow(IMAGE_RESULT_EXPIRED_ERROR);

  expect(connections).toBe(2);
  expect(upstreamCalls).toBe(1);
  expect(redis.state.lists.get(`mcp:media-spend:v1:${SESSION}`)).toHaveLength(1);
});
