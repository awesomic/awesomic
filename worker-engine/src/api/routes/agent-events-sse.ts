/**
 * GET /agent/sessions/:sessionId/events — SSE replay + live stream.
 *
 * Format mirrors the v1 SSE stream (`id: <seq>\ndata: <JSON>\n\n`) so the
 * UI's `seq-watermark` provider works unchanged. The discriminator stays
 * `message_type` rather than the v1 `type` so consumers can branch on
 * the v2 union.
 *
 * Replay order:
 *   1. Open the SSE stream + send `retry: 3000`.
 *   2. Subscribe to the chat event bus FIRST (buffer events during replay, up to
 *      `AGENT_SSE_REPLAY_BUFFER_MAX_BYTES`; past it the stream closes for resume).
 *   3. Load existing rows from `agent_messages` strictly after `Last-Event-ID`.
 *   4. Emit `replay_complete` so the client can distinguish history from live events.
 *   5. Flush buffered events newer than the max replayed seq.
 *   6. Start the keepalive timer (a named `keepalive` event every 10s, so the
 *      client and the proxies in between can tell a quiet stream from a dead one)
 *      and the periodic access re-check that closes the stream once the
 *      viewer loses access to the chat.
 *
 * Step 1→4 ordering prevents a tiny race where the worker pushes an
 * envelope BETWEEN the replay query finishing and the subscriber being
 * registered. Mirrors the fix that landed in `run-events-sse.ts`.
 */

import { Buffer } from "node:buffer";
import type { ChatEventBus } from "@/agent/chat-event-bus.ts";
import { toPublicAgentEnvelope } from "@/agent/public-agent-envelope.ts";
import type { AgentSessionStore } from "@/agent/session.ts";
import { type SseAccessCheck, watchSseAccess } from "@/api/sse-access-revalidation.ts";
import type { UserSseConnectionRegistry } from "@/api/user-sse-connection-registry.ts";
import { isValidUUID, NotFoundError, ValidationError } from "@/shared/index.ts";
import { createLogger } from "@/shared/logger.ts";
import { AGENT_SESSION_KEEPALIVE_EVENT, type AgentEventEnvelope } from "@/shared/types/events.ts";

const log = createLogger("agent-sse");
export const AGENT_SSE_KEEPALIVE_INTERVAL_MS = 10_000;
const SSE_IDENTITY_CONTENT_ENCODING = "identity";
const REPLAY_PAGE_SIZE = 1_000; // Bound replay queries and let the stream apply backpressure.
const SSE_QUEUE_HIGH_WATER_MARK_BYTES = 1_024 * 1_024;
/**
 * Live envelopes held while a paged replay waits on a slow reader. Past this
 * the stream closes without `replay_complete`, and the client reconnects from
 * the last replayed seq instead of the server holding an unbounded backlog.
 */
export const AGENT_SSE_REPLAY_BUFFER_MAX_BYTES = SSE_QUEUE_HIGH_WATER_MARK_BYTES;
/**
 * Query-param fallback for the replay resume point. Native EventSource sends
 * `Last-Event-ID` automatically when it auto-reconnects, but a client that
 * deliberately tears down and rebuilds the EventSource (manual backoff) can't
 * set that header — it passes the resume point here so replay continues from
 * where it stopped instead of restarting at 0 and looping forever on a heavy
 * transcript that can't finish within the proxy window.
 */
const RESUME_SEQ_QUERY_PARAM = "after_seq";

/** Wire-visible: the Sentry Logs message for one stream's history replay. */
export const AGENT_SSE_REPLAY_LOG_MESSAGE = "agent SSE replay";

interface ReplayMeasure {
  afterSeq: number;
  headSeq: number;
  rows: number;
  bytes: number;
  durationMs: number;
  completed: boolean;
}

/**
 * Scalar fields only, so Sentry Logs keeps them all. `rows_behind_head` is how far
 * the client's resume point sat behind the newest row when the stream opened: a
 * chat opened from its newest page should show ~0.
 */
export function agentSseReplayLogFields(sessionId: string, measure: ReplayMeasure): Record<string, unknown> {
  return {
    session_id: sessionId,
    after_seq: measure.afterSeq,
    head_seq: measure.headSeq,
    rows_behind_head: Math.max(0, measure.headSeq - measure.afterSeq),
    replay_rows: measure.rows,
    replay_bytes: measure.bytes,
    replay_ms: Math.round(measure.durationMs),
    completed: measure.completed,
  };
}

function parseResumeSeq(value: string | null): number | null {
  if (value === null) return null;
  const parsed = parseInt(value, 10);
  if (Number.isNaN(parsed) || parsed < 0) return null;
  return parsed;
}

// Last-Event-ID header wins (native reconnect); the query param is the manual
// fallback. Either absent/invalid → replay from the beginning.
function resolveResumeSeq(req: Request): number {
  const fromHeader = parseResumeSeq(req.headers.get("Last-Event-ID"));
  if (fromHeader !== null) return fromHeader;
  const fromQuery = parseResumeSeq(new URL(req.url).searchParams.get(RESUME_SEQ_QUERY_PARAM));
  return fromQuery ?? 0;
}

export function createAgentEventsSseHandler(
  store: AgentSessionStore,
  bus: ChatEventBus,
  userConnections?: UserSseConnectionRegistry,
) {
  return async function handleAgentEventsSse(
    req: Request,
    sessionId: string,
    userId?: string,
    accessCheck?: SseAccessCheck,
  ): Promise<Response> {
    if (!isValidUUID(sessionId)) {
      throw new ValidationError("session_id must be a valid UUID", { sessionId: "must be a valid UUID" });
    }

    const session = await store.getById(sessionId);
    if (!session) throw new NotFoundError("Session", sessionId);

    const afterSeq = resolveResumeSeq(req);
    let cleanupStream: (() => void) | null = null;
    let wakeBackpressure: (() => void) | null = null;

    const stream = new ReadableStream<Uint8Array>(
      {
        cancel() {
          cleanupStream?.();
        },
        start(controller) {
          void (async () => {
            const encoder = new TextEncoder();
            let closed = false;
            let unsubscribe: (() => void) | null = null;
            let unsubscribeSide: (() => void) | null = null;
            let unregisterUser: (() => void) | null = null;
            let keepaliveTimer: ReturnType<typeof setInterval> | null = null;
            let stopAccessWatch: (() => void) | null = null;
            cleanupStream = cleanup;

            const waitForBackpressure = async (): Promise<void> => {
              while (!closed && controller.desiredSize !== null && controller.desiredSize <= 0) {
                await new Promise<void>((resolve) => {
                  wakeBackpressure = resolve;
                });
              }
            };

            function enqueue(chunk: string): boolean {
              if (closed) return false;
              try {
                controller.enqueue(encoder.encode(chunk));
                return true;
              } catch (err) {
                log.warn("agent SSE write failed", { session_id: sessionId, error: String(err) });
                closed = true;
                return false;
              }
            }

            function envelopeChunk(env: AgentEventEnvelope): string {
              return `id: ${env.seq}\ndata: ${JSON.stringify(toPublicAgentEnvelope(env))}\n\n`;
            }

            function sendEnvelope(env: AgentEventEnvelope): boolean {
              return enqueue(envelopeChunk(env));
            }

            function sendNamedEvent(name: string, payload: unknown): boolean {
              return enqueue(`event: ${name}\ndata: ${JSON.stringify(payload)}\n\n`);
            }

            function cleanup(): void {
              if (keepaliveTimer) clearInterval(keepaliveTimer);
              keepaliveTimer = null;
              stopAccessWatch?.();
              stopAccessWatch = null;
              unsubscribe?.();
              unsubscribe = null;
              unsubscribeSide?.();
              unsubscribeSide = null;
              unregisterUser?.();
              unregisterUser = null;
              wakeBackpressure?.();
              wakeBackpressure = null;
              if (!closed) {
                closed = true;
                try {
                  controller.close();
                } catch {
                  /* already closed */
                }
              }
            }

            req.signal.addEventListener("abort", cleanup, { once: true });
            if (req.signal.aborted) {
              cleanup();
              return;
            }

            if (userConnections && userId) {
              unregisterUser = userConnections.register(userId, cleanup);
              if (closed) return;
            }

            if (accessCheck) {
              stopAccessWatch = watchSseAccess({
                check: accessCheck,
                onRevoked: cleanup,
                stream: `agent-session:${sessionId}`,
              });
            }

            enqueue(`retry: 3000\n\n`);

            // 1. Subscribe BEFORE replay — buffer envelopes that arrive while we
            // load history, then flush them after replay finishes.
            const buffer: Array<{ seq: number; id: string; chunk: string }> = [];
            let bufferedBytes = 0;
            let replaying = true;
            let maxReplaySeq = afterSeq;
            // Ids of the newest replayed rows by seq. Only a row written around the
            // connect can still arrive live after replay, so this window is enough
            // to drop late copies; a row at a replayed seq with another id is new —
            // a reset deleted the later rows and the session reuses their seqs.
            const replayedIds = new Map<number, string>();
            unsubscribe = bus.subscribe(sessionId, (env) => {
              if (closed) return;
              if (replaying) {
                const chunk = envelopeChunk(env);
                bufferedBytes += Buffer.byteLength(chunk);
                if (bufferedBytes > AGENT_SSE_REPLAY_BUFFER_MAX_BYTES) {
                  log.warn("agent SSE live buffer full during replay; closing for resume", { session_id: sessionId });
                  cleanup();
                  return;
                }
                buffer.push({ seq: env.seq, id: env.id, chunk });
                return;
              }
              // A cross-worker copy of a row replay already sent can arrive late.
              if (replayedIds.get(env.seq) !== env.id) {
                if (!sendEnvelope(env)) cleanup();
              }
            });

            // Another worker may run this turn (release overlap): its events arrive over Redis
            // only once the subscription is live, so wait for that before reading history.
            await bus.whenSubscribed?.(sessionId);
            if (closed) return;

            // 2. Replay from DB.
            const replay = {
              afterSeq,
              headSeq: afterSeq,
              rows: 0,
              bytes: 0,
              durationMs: 0,
              completed: false,
            };
            const replayStartedAt = performance.now();
            const logReplay = (completed: boolean): void => {
              replay.completed = completed;
              replay.durationMs = performance.now() - replayStartedAt;
              log.info(AGENT_SSE_REPLAY_LOG_MESSAGE, agentSseReplayLogFields(sessionId, replay));
            };
            try {
              const replayCeiling = await store.latestSeq(sessionId);
              replay.headSeq = replayCeiling;
              let cursor = afterSeq;
              while (!closed && cursor < replayCeiling) {
                const existing = await store.loadMessages(sessionId, cursor, REPLAY_PAGE_SIZE);
                let exceededCeiling = false;
                for (const env of existing) {
                  if (env.seq > replayCeiling) {
                    exceededCeiling = true;
                    break;
                  }
                  const chunk = envelopeChunk(env);
                  replay.rows += 1;
                  replay.bytes += Buffer.byteLength(chunk);
                  if (!enqueue(chunk)) {
                    logReplay(false);
                    cleanup();
                    return;
                  }
                  if (env.seq > maxReplaySeq) maxReplaySeq = env.seq;
                  replayedIds.set(env.seq, env.id);
                  if (replayedIds.size > REPLAY_PAGE_SIZE)
                    replayedIds.delete(replayedIds.keys().next().value as number);
                  cursor = env.seq;
                }
                if (existing.length < REPLAY_PAGE_SIZE || exceededCeiling || cursor >= replayCeiling) break;
                await waitForBackpressure();
              }
            } catch (err) {
              log.error("agent SSE replay failed", { session_id: sessionId, error: String(err) });
              logReplay(false);
              cleanup();
              return;
            }
            logReplay(!closed);

            // 3. Mark the replay boundary before flushing bus-buffered events.
            // Buffered envelopes happened after this connection opened, so the UI
            // should treat them as live while still suppressing historical chimes.
            if (!sendNamedEvent("replay_complete", { after_seq: maxReplaySeq })) {
              cleanup();
              return;
            }

            // 4. Flush buffered (subscribed) envelopes, minus the rows replay already sent.
            replaying = false;
            for (const { seq, id, chunk } of buffer) {
              if (replayedIds.get(seq) !== id) {
                if (!enqueue(chunk)) {
                  cleanup();
                  return;
                }
              }
            }
            buffer.length = 0;

            // 4b. Side-channel (named SSE events that don't live in agent_messages,
            // e.g. `task_renamed` after Haiku regenerates the title). No replay —
            // these are ephemeral; the client reconciles via REST on reconnect.
            unsubscribeSide = bus.subscribeSide(sessionId, (event) => {
              if (closed) return;
              if (!sendNamedEvent(event.type, event.payload)) cleanup();
            });

            // The client may have gone away during replay; its abort event has
            // already fired, so arming timers now would leak them.
            if (closed || req.signal.aborted) {
              cleanup();
              return;
            }

            // 5. Keepalive — a named event with no `id`, so it never consumes seq
            // space, but the browser sees it: a phone whose network changed under
            // an open stream gets no error, only silence, and reconnects on it.
            // The first one goes out now, so the client can tell silence from a
            // quiet chat from the moment replay ends.
            const keepalive = (): void => {
              if (!sendNamedEvent(AGENT_SESSION_KEEPALIVE_EVENT, {})) cleanup();
            };
            keepalive();
            if (closed) return;
            keepaliveTimer = setInterval(keepalive, AGENT_SSE_KEEPALIVE_INTERVAL_MS);
          })().catch((err) => {
            log.error("agent SSE stream setup failed", { session_id: sessionId, error: String(err) });
            cleanupStream?.();
          });
        },
        pull() {
          // A pull means the consumer made room in the byte queue.
          const waiter = wakeBackpressure;
          wakeBackpressure = null;
          waiter?.();
        },
      },
      {
        highWaterMark: SSE_QUEUE_HIGH_WATER_MARK_BYTES,
        size: (chunk) => chunk?.byteLength ?? 0,
      },
    );

    return new Response(stream, {
      status: 200,
      headers: {
        "Content-Type": "text/event-stream",
        // Caddy's site-wide `encode gzip` matcher includes `text/*`. Mark SSE
        // as identity encoded so small message.delta packets flush immediately
        // instead of accumulating inside the gzip writer until the final event.
        "Content-Encoding": SSE_IDENTITY_CONTENT_ENCODING,
        "Cache-Control": "no-cache",
        Connection: "keep-alive",
        "X-Accel-Buffering": "no",
      },
    });
  };
}
