// worker-engine/src/sandbox/proxy/media-request-replay.ts
//
// Keeps a paid media result for a short time so a client retry of the same
// logical request (media-request-replay-contract.ts) is answered without a
// second upstream call or a second charge.
//
// The broker runs as several worker replicas behind one load balancer, so a
// retry rarely reaches the replica that served the first attempt. State is
// therefore shared:
// - Redis holds one small marker per (sandbox, session, turn, key):
//   `pending` while the first attempt runs, `done` once it produced a result.
//   Production Redis is `noeviction` and also holds the agent queue, so it never
//   carries the multi-MB response bytes.
// - The bytes go to a reserved directory on the artifacts volume every replica
//   mounts, written atomically, bounded by count of bytes and by age.
//
// Keyed responses are teed (keepMediaResponseForReplay): the host branch
// drains the upstream at full speed whatever the sandbox leg does, so a slow
// sandbox connection holds that response in memory until it is delivered —
// bounded per request by the response size and per sandbox by the rate limiter.
//
// The scope is derived only from the authenticated token (sandbox, session,
// turn) plus the client key, hashed together. Another chat or user sending the
// same key addresses a different entry.

import { createHash, randomUUID } from "node:crypto";
import { mkdir, readdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type Redis from "ioredis";
import { createLogger } from "@/shared/logger.ts";
import { openRouterErrorEnvelope } from "@/tools/imagegen/openrouter-error-envelope.ts";
import { OPENROUTER_IMAGES_PATH } from "@/tools/imagegen/openrouter-images-api.ts";
import {
  MEDIA_REQUEST_IN_PROGRESS,
  MEDIA_REQUEST_IN_PROGRESS_STATUS,
  MEDIA_REQUEST_KEY_HELD_HEADER,
  MEDIA_REQUEST_REPLAY_METHOD,
  MEDIA_REQUEST_REPLAYED_HEADER,
  MEDIA_REQUEST_RESULT_EXPIRED,
  MEDIA_REQUEST_RESULT_EXPIRED_STATUS,
} from "./media-request-replay-contract.ts";
import { BROKER_UPSTREAM_RESPONSE_HEADER } from "./upstream-transport-contract.ts";

const log = createLogger("media-request-replay");

const MARKER_PREFIX = "media-request-replay:v1:";
/** Longer than the slowest image call seen in production (≈330 s) plus its retry. */
const PENDING_TTL_SECONDS = 15 * 60;
/** "This key already produced a paid result" — outlives the kept bytes by design. */
const DONE_TTL_SECONDS = 24 * 60 * 60;
/** A retry follows its failure within seconds; the bytes need not live long. */
const KEPT_BYTES_TTL_MS = 15 * 60 * 1000;
/** Largest single response kept; a bigger one is answered with RESULT_EXPIRED on retry. */
export const MEDIA_REPLAY_MAX_ENTRY_BYTES = 64 * 1024 * 1024;
/** Whole-directory ceiling; the oldest entries go first. */
const KEPT_BYTES_BUDGET = 2 * 1024 * 1024 * 1024;
/** How long one lookup waits for a running first attempt before answering IN_PROGRESS. */
const DEFAULT_PENDING_WAIT_MS = 25_000;
const PENDING_POLL_MS = 500;
/** Bound on the host's own read of a keyed answer; inside PENDING_TTL_SECONDS. */
const HOST_READ_DEADLINE_MS = 10 * 60 * 1000;

/** Compare-and-delete: only the attempt that claimed the key may free it. */
const RELEASE_SCRIPT = "if redis.call('GET', KEYS[1]) == ARGV[1] then return redis.call('DEL', KEYS[1]) end return 0";

export interface MediaReplayScope {
  /** All four come from the verified token / admitted turn, never request input — except the key. */
  sandboxName: string;
  sessionId: string;
  turnId: string;
  requestKey: string;
}

export type MediaReplayLookup =
  | Readonly<{ kind: "absent" }>
  | Readonly<{ kind: "replay"; body: Uint8Array<ArrayBuffer>; contentType: string | null }>
  | Readonly<{ kind: "in_progress" }>
  | Readonly<{ kind: "expired" }>;

export interface MediaReplayLease {
  /**
   * The upstream answered successfully: mark the key done for good and keep the
   * bytes when given. Without bytes a later ask gets RESULT_EXPIRED, never a
   * second upstream call.
   */
  complete(result: { body: Uint8Array; contentType: string | null } | null): Promise<void>;
  /** Nothing was paid for: free the key so a retry is an ordinary first attempt. */
  release(): Promise<void>;
}

export interface MediaRequestReplayStore {
  /** Waits (bounded) while another attempt holds the key, then reports what the key has. */
  lookup(scope: MediaReplayScope, signal?: AbortSignal): Promise<MediaReplayLookup>;
  /** Claims the key for one upstream attempt; null when another attempt holds it. */
  claim(scope: MediaReplayScope): Promise<MediaReplayLease | null>;
}

type ReplayRedis = Pick<Redis, "get" | "set" | "eval">;

type Marker = Readonly<{ state: "pending"; owner: string }> | Readonly<{ state: "done"; contentType: string | null }>;

/** One opaque id per scope: the hash keeps tenant ids and keys out of file names and Redis keys. */
export function mediaReplayScopeId(scope: MediaReplayScope): string {
  return createHash("sha256")
    .update(JSON.stringify([scope.sandboxName, scope.sessionId, scope.turnId, scope.requestKey]))
    .digest("hex");
}

function parseMarker(raw: string | null): Marker | null {
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    if (parsed.state === "pending" && typeof parsed.owner === "string")
      return { state: "pending", owner: parsed.owner };
    if (parsed.state === "done") {
      return { state: "done", contentType: typeof parsed.contentType === "string" ? parsed.contentType : null };
    }
  } catch {
    // An unreadable marker is treated as a paid result we cannot serve (below).
  }
  return null;
}

export function createMediaRequestReplayStore(input: {
  redis: ReplayRedis;
  /** Absolute path of the reserved directory on the shared artifacts volume. */
  directory: string;
  pendingWaitMs?: number;
}): MediaRequestReplayStore {
  const { redis, directory } = input;
  const pendingWaitMs = input.pendingWaitMs ?? DEFAULT_PENDING_WAIT_MS;
  const now = Date.now;
  const filePath = (id: string) => join(directory, `${id}.bin`);

  async function readKept(id: string): Promise<Uint8Array<ArrayBuffer> | null> {
    try {
      const path = filePath(id);
      const info = await stat(path);
      if (now() - info.mtimeMs > KEPT_BYTES_TTL_MS) return null;
      return new Uint8Array(await readFile(path));
    } catch {
      return null;
    }
  }

  /** Age and byte-budget bound for the kept bytes; runs on every write. */
  async function evictKept(): Promise<void> {
    let names: string[];
    try {
      names = await readdir(directory);
    } catch {
      return;
    }
    const entries: { path: string; mtimeMs: number; size: number }[] = [];
    for (const name of names) {
      const path = join(directory, name);
      try {
        const info = await stat(path);
        entries.push({ path, mtimeMs: info.mtimeMs, size: info.size });
      } catch {
        // Removed by another replica meanwhile.
      }
    }
    entries.sort((a, b) => a.mtimeMs - b.mtimeMs);
    let total = entries.reduce((sum, entry) => sum + entry.size, 0);
    for (const entry of entries) {
      if (now() - entry.mtimeMs <= KEPT_BYTES_TTL_MS && total <= KEPT_BYTES_BUDGET) break;
      await rm(entry.path, { force: true }).catch(() => undefined);
      total -= entry.size;
    }
  }

  return {
    async lookup(scope, signal) {
      const id = mediaReplayScopeId(scope);
      const key = `${MARKER_PREFIX}${id}`;
      const deadline = now() + pendingWaitMs;
      for (;;) {
        const raw = await redis.get(key);
        if (raw === null) return { kind: "absent" };
        const marker = parseMarker(raw);
        if (!marker) return { kind: "expired" };
        if (marker.state === "done") {
          const body = await readKept(id);
          return body ? { kind: "replay", body, contentType: marker.contentType } : { kind: "expired" };
        }
        if (now() >= deadline || signal?.aborted) return { kind: "in_progress" };
        await Bun.sleep(PENDING_POLL_MS);
      }
    },

    async claim(scope) {
      const id = mediaReplayScopeId(scope);
      const key = `${MARKER_PREFIX}${id}`;
      const pending = JSON.stringify({ state: "pending", owner: randomUUID() });
      const claimed = await redis.set(key, pending, "EX", PENDING_TTL_SECONDS, "NX");
      if (claimed !== "OK") return null;
      let settled = false;
      return {
        async complete(result) {
          if (settled) return;
          settled = true;
          if (result && result.body.byteLength <= MEDIA_REPLAY_MAX_ENTRY_BYTES) {
            try {
              await mkdir(directory, { recursive: true });
              const temp = join(directory, `.${id}.${randomUUID()}.tmp`);
              await writeFile(temp, result.body);
              await rename(temp, filePath(id));
              await evictKept();
            } catch (error) {
              // The marker below still records the paid result: a retry gets an
              // honest RESULT_EXPIRED rather than a second paid generation.
              log.error("media replay result was not kept", { error: String(error) });
            }
          }
          await redis.set(
            key,
            JSON.stringify({ state: "done", contentType: result?.contentType ?? null }),
            "EX",
            DONE_TTL_SECONDS,
          );
        },
        async release() {
          if (settled) return;
          settled = true;
          await redis.eval(RELEASE_SCRIPT, 1, key, pending);
        },
      };
    },
  };
}

// ---------------------------------------------------------------------------
// Broker integration (handler.ts)
// ---------------------------------------------------------------------------

/** Paid media create paths a client may key: image create (both APIs) and video submit. */
const KEYED_MEDIA_CREATE_PATHS: ReadonlySet<string> = new Set([
  "/api/v1/chat/completions",
  `/api/v1${OPENROUTER_IMAGES_PATH}`,
  "/api/v1/videos",
]);

/**
 * `create` is the paid POST itself; `replay` asks for its lost answer
 * (MEDIA_REQUEST_REPLAY_METHOD) and is answered from the store alone.
 */
export type KeyedMediaRequest = "create" | "replay";

export function classifyKeyedMediaRequest(method: string, strippedPath: string): KeyedMediaRequest | null {
  if (!KEYED_MEDIA_CREATE_PATHS.has(strippedPath)) return null;
  if (method === "POST") return "create";
  return method === MEDIA_REQUEST_REPLAY_METHOD ? "replay" : null;
}

function replayError(code: string, status: number, retryAfterSeconds?: number): Response {
  return Response.json(
    { error: { code } },
    { status, headers: retryAfterSeconds ? { "Retry-After": String(retryAfterSeconds) } : undefined },
  );
}

/**
 * Answer a keyed request from what its key already has, or say a create may
 * proceed upstream. A replay request never proceeds: a key this broker does not
 * hold is RESULT_EXPIRED. Runs after the signed turn fence and before media
 * policy: a result this turn already paid for is delivered even if that payment
 * used up the payer's balance.
 */
export async function lookupMediaReplay(
  store: MediaRequestReplayStore,
  scope: MediaReplayScope,
  request: KeyedMediaRequest,
  signal: AbortSignal | undefined,
): Promise<Response | null> {
  let found: MediaReplayLookup;
  try {
    found = await store.lookup(scope, signal);
  } catch {
    return replayError("MEDIA_REPLAY_UNAVAILABLE", 503);
  }
  switch (found.kind) {
    case "absent":
      return request === "replay"
        ? replayError(MEDIA_REQUEST_RESULT_EXPIRED, MEDIA_REQUEST_RESULT_EXPIRED_STATUS)
        : null;
    case "replay":
      return new Response(found.body, {
        status: 200,
        headers: {
          "Content-Type": found.contentType ?? "application/json",
          [MEDIA_REQUEST_REPLAYED_HEADER]: "1",
          [MEDIA_REQUEST_KEY_HELD_HEADER]: "1",
          // The bytes are the upstream provider's answer, kept verbatim.
          [BROKER_UPSTREAM_RESPONSE_HEADER]: "1",
        },
      });
    case "in_progress":
      return replayError(MEDIA_REQUEST_IN_PROGRESS, MEDIA_REQUEST_IN_PROGRESS_STATUS, 2);
    case "expired":
      return replayError(MEDIA_REQUEST_RESULT_EXPIRED, MEDIA_REQUEST_RESULT_EXPIRED_STATUS);
  }
}

/** Claim the key right before the upstream call; a lost race answers IN_PROGRESS. */
export async function claimMediaReplay(
  store: MediaRequestReplayStore,
  scope: MediaReplayScope,
): Promise<{ lease: MediaReplayLease } | { response: Response }> {
  try {
    const lease = await store.claim(scope);
    if (lease) return { lease };
    return { response: replayError(MEDIA_REQUEST_IN_PROGRESS, MEDIA_REQUEST_IN_PROGRESS_STATUS, 2) };
  } catch {
    // If Redis took the claim but its reply was lost, the key stays pending
    // with no owner until its TTL: asks get IN_PROGRESS, never a second call.
    return { response: replayError("MEDIA_REPLAY_UNAVAILABLE", 503) };
  }
}

/** An error envelope is a few hundred bytes; a generated image is far larger and is never parsed here. */
const ERROR_ENVELOPE_MAX_BYTES = 64 * 1024;

/** A 200 that carries OpenRouter's error envelope is a failed generation, not a paid one. */
function isProviderErrorAnswer(body: Uint8Array): boolean {
  if (body.byteLength > ERROR_ENVELOPE_MAX_BYTES) return false;
  let raw: unknown;
  try {
    raw = JSON.parse(new TextDecoder().decode(body));
  } catch {
    // Not one JSON document (an event stream, say): an answer, kept verbatim.
    return false;
  }
  return openRouterErrorEnvelope(raw, 200) !== null;
}

/**
 * Tee a successful upstream response: one branch goes to the sandbox, the other
 * is read to the end by the host whatever happens to the sandbox connection.
 * Reading the host branch is what runs the billing capture upstream of this
 * tee, so the charge and the kept copy are settled together, and a connection
 * the edge cuts can no longer cut the host's own read.
 *
 * The answer is judged by what the upstream sent, never by whether usage could
 * be priced: a complete 2xx answer is kept for replay unless it is OpenRouter's
 * error envelope. Once the 2xx headers carried the key-held promise, the key is
 * never freed for a paid outcome: an answer that broke, stalled, or is too large
 * to keep may already have been paid for, so it is marked done without bytes
 * and a later ask gets RESULT_EXPIRED instead of a second upstream call.
 */
export function keepMediaResponseForReplay(response: Response, lease: MediaReplayLease): Response {
  if (!response.ok || response.body === null) {
    void lease.release().catch(() => undefined);
    return response;
  }
  const [toClient, toHost] = response.body.tee();
  const contentType = response.headers.get("content-type");
  void (async () => {
    const chunks: Uint8Array[] = [];
    let size = 0;
    let complete = false;
    const reader = toHost.getReader();
    // A stalled upstream must not pin the claim and its buffered bytes forever.
    let timedOut = false;
    const stalled = setTimeout(() => {
      timedOut = true;
      void reader.cancel().catch(() => undefined);
    }, HOST_READ_DEADLINE_MS);
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        size += value.byteLength;
        if (size <= MEDIA_REPLAY_MAX_ENTRY_BYTES) chunks.push(value);
      }
      complete = !timedOut;
    } catch {
      // The upstream body itself broke after a 2xx: the outcome is unknown.
    } finally {
      clearTimeout(stalled);
    }
    try {
      if (!complete) {
        log.warn("keyed media answer ended before its body did; kept as answered without bytes", {
          event: "media_request_replay_answer_broken",
          timed_out: timedOut,
          bytes_read: size,
        });
        await lease.complete(null);
        return;
      }
      if (size > MEDIA_REPLAY_MAX_ENTRY_BYTES) {
        await lease.complete(null);
        return;
      }
      const body = Buffer.concat(chunks);
      if (isProviderErrorAnswer(body)) await lease.release();
      else await lease.complete({ body, contentType });
    } catch (error) {
      log.error("media replay lease was not settled", { error: String(error) });
    }
  })();
  const headers = new Headers(response.headers);
  // Tells the client a replay request for a lost answer is safe: this key is never sent upstream again.
  headers.set(MEDIA_REQUEST_KEY_HELD_HEADER, "1");
  return new Response(toClient, { status: response.status, statusText: response.statusText, headers });
}
