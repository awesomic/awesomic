/**
 * Reaching the worker that owns a live turn from wherever `run_agent` was called.
 *
 * The child must run where the turn runs: that worker holds the turn's sandbox,
 * filesystem authority, transcript stream, billing hooks, and Stop signal. The
 * caller may be elsewhere — the studio-tools broker is stateless and, during a
 * release, can land on the other worker; a host stdio MCP process is a separate
 * process. So:
 *
 * - In the owning process the call goes straight to the turn's handler.
 * - Anywhere else it is a Redis request/response keyed by the turn. The request
 *   is published on one channel every worker listens to; only the worker that
 *   has the turn registered answers, on a per-request list the caller BLPOPs:
 *   `accepted` at once, a `heartbeat` while the child runs, then the `outcome`.
 *   For a start, no `accepted` within RUN_AGENT_ACK_TIMEOUT_SEC means the owner
 *   is gone or late; a late owner may still launch the child, and the same start
 *   again joins it (`turn-host.ts`). A wait gives its owner the heartbeat window
 *   for that too, so a busy owner is not taken for a gone one. No heartbeat within
 *   RUN_AGENT_HEARTBEAT_TIMEOUT_SEC means the owner went away mid-run. Each fails
 *   with a plain error, never a hang.
 *
 * The turn identity (session + turn message) always comes from server-side
 * authority — the broker's signed token, the stdio process's server-written
 * env, or the inline server's closure — never from the tool input.
 */

import { createHmac, randomUUID, timingSafeEqual } from "node:crypto";
import { deriveSomicSecretSubkey, SOMIC_SECRET_ENC_KEY_ENV } from "@/secrets/key-material.ts";
import {
  isRunAgentWait,
  parseRunAgentCall,
  parseRunAgentOutcome,
  type RunAgentCall,
  type RunAgentOutcome,
} from "./contract.ts";

const RUN_AGENT_REQUEST_CHANNEL = "agent-run:request";
const RUN_AGENT_RESPONSE_KEY_PREFIX = "agent-run:response:";
/** How long a start waits for the owning worker to accept it (a wait uses the heartbeat window). */
const RUN_AGENT_ACK_TIMEOUT_SEC = 5;
/** How often the owning worker reports a running child. */
const RUN_AGENT_HEARTBEAT_INTERVAL_MS = 10_000;
/** A silent owner for this long is gone. */
const RUN_AGENT_HEARTBEAT_TIMEOUT_SEC = 45;
/** A response list nobody reads expires on its own. */
const RUN_AGENT_RESPONSE_TTL_SEC = 600;

export const RUN_AGENT_OWNER_GONE_ERROR =
  "The worker running this turn did not answer (it may have restarted). Repeat the exact same call once: if the sub-agent started anyway, that returns it instead of starting a second one. If this error comes back, the turn's worker is gone and the sub-agent did not run.";
export const RUN_AGENT_OWNER_LOST_ERROR =
  "The worker running this turn stopped answering while the sub-agent ran (it may have restarted). Its result is lost.";
export const RUN_AGENT_CANCELLED_ERROR = "run_agent was cancelled before the sub-agent finished.";
/**
 * A wait whose owner gave no sign of life for the heartbeat window
 * (`RUN_AGENT_HEARTBEAT_TIMEOUT_SEC`, accept included), or that no worker heard.
 * Sub-agents run in the owning worker's process and stop with its turn, so
 * without a live owner there is no answer left to wait for.
 */
export const RUN_AGENT_WAIT_OWNER_GONE_ERROR =
  "The worker running this turn is gone (it may have restarted), and its sub-agents stopped with it. Start the work again if you still need it.";

export interface RunAgentTurnScope {
  sessionId: string;
  turnMessageId: string;
  /**
   * The turn's relay token (`signRunAgentTurnToken`), for a caller that holds
   * no signing key itself (the stdio process gets it from its server-written
   * env). A caller with the key signs on its own.
   */
  turnToken?: string;
}

const RUN_AGENT_TURN_TOKEN_INFO = "run-agent-turn-token-v1";

/**
 * The relay's signing key, derived from the server secret, or null when the
 * deployment has none (then only same-process calls work: a relayed request
 * is never accepted unsigned).
 */
export function runAgentTurnTokenKeyFromEnv(): Buffer | null {
  try {
    return deriveSomicSecretSubkey(process.env[SOMIC_SECRET_ENC_KEY_ENV]?.trim(), RUN_AGENT_TURN_TOKEN_INFO);
  } catch {
    return null;
  }
}

/**
 * A per-turn token over the session and turn message. A process that can reach
 * Redis but holds no token for a turn cannot start children for it.
 */
export function signRunAgentTurnToken(
  key: Uint8Array,
  scope: Pick<RunAgentTurnScope, "sessionId" | "turnMessageId">,
): string {
  return createHmac("sha256", key)
    .update(`${RUN_AGENT_TURN_TOKEN_INFO}.${scope.sessionId}.${scope.turnMessageId}`)
    .digest("base64url");
}

export function verifyRunAgentTurnToken(
  key: Uint8Array | null,
  scope: Pick<RunAgentTurnScope, "sessionId" | "turnMessageId">,
  token: string | undefined,
): boolean {
  if (!key || !token) return false;
  const expected = Buffer.from(signRunAgentTurnToken(key, scope), "base64url");
  const supplied = Buffer.from(token, "base64url");
  return supplied.byteLength === expected.byteLength && timingSafeEqual(supplied, expected);
}

export interface RunAgentTurnHandler {
  sessionId: string;
  run(call: RunAgentCall, signal: AbortSignal): Promise<RunAgentOutcome>;
}

export interface RunAgentTurnRegistry {
  /** Serve one live turn; the returned function stops serving it. */
  register(turnMessageId: string, handler: RunAgentTurnHandler): () => void;
  get(turnMessageId: string): RunAgentTurnHandler | undefined;
}

export function createRunAgentTurnRegistry(): RunAgentTurnRegistry {
  const handlers = new Map<string, RunAgentTurnHandler>();
  return {
    register(turnMessageId, handler) {
      handlers.set(turnMessageId, handler);
      return () => {
        if (handlers.get(turnMessageId) === handler) handlers.delete(turnMessageId);
      };
    },
    get(turnMessageId) {
      return handlers.get(turnMessageId);
    },
  };
}

/** Run one request on a local handler, refusing a session that does not own the turn. */
function runLocal(
  handler: RunAgentTurnHandler,
  scope: RunAgentTurnScope,
  request: RunAgentCall,
  signal: AbortSignal,
): Promise<RunAgentOutcome> {
  if (handler.sessionId !== scope.sessionId) {
    return Promise.resolve({ ok: false, error: "run_agent is not available for this chat." });
  }
  return handler.run(request, signal).catch(
    (error: unknown): RunAgentOutcome => ({
      ok: false,
      error: `run_agent failed: ${error instanceof Error ? error.message : String(error)}`,
    }),
  );
}

type RunAgentRequestMessage =
  | {
      kind: "run";
      requestId: string;
      sessionId: string;
      turnMessageId: string;
      turnToken?: string;
      request: RunAgentCall;
    }
  | { kind: "cancel"; requestId: string };

type RunAgentResponseMessage =
  | { kind: "accepted" }
  | { kind: "heartbeat" }
  | { kind: "outcome"; outcome: RunAgentOutcome };

function isNonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.length > 0;
}

/** The one parse of a relayed request; null for anything malformed. */
export function parseRunAgentRequestMessage(message: string): RunAgentRequestMessage | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(message);
  } catch {
    return null;
  }
  if (typeof parsed !== "object" || parsed === null) return null;
  const record = parsed as Record<string, unknown>;
  if (!isNonEmptyString(record.requestId)) return null;
  if (record.kind === "cancel") return { kind: "cancel", requestId: record.requestId };
  if (record.kind !== "run" || !isNonEmptyString(record.sessionId) || !isNonEmptyString(record.turnMessageId)) {
    return null;
  }
  const request = parseRunAgentCall(record.request);
  if (!request.ok) return null;
  return {
    kind: "run",
    requestId: record.requestId,
    sessionId: record.sessionId,
    turnMessageId: record.turnMessageId,
    ...(isNonEmptyString(record.turnToken) ? { turnToken: record.turnToken } : {}),
    request: request.value,
  };
}

function parseRunAgentResponseMessage(message: string): RunAgentResponseMessage | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(message);
  } catch {
    return null;
  }
  if (typeof parsed !== "object" || parsed === null) return null;
  const record = parsed as Record<string, unknown>;
  if (record.kind === "accepted" || record.kind === "heartbeat") return { kind: record.kind };
  if (record.kind !== "outcome") return null;
  const outcome = parseRunAgentOutcome(record.outcome);
  return outcome ? { kind: "outcome", outcome } : null;
}

function responseKey(requestId: string): string {
  return `${RUN_AGENT_RESPONSE_KEY_PREFIX}${requestId}`;
}

/** A subscriber connection (ioredis in subscriber mode); it may carry other channels. */
interface RunAgentSubscriber {
  on(event: "message", listener: (channel: string, message: string) => void): unknown;
  subscribe(channel: string): Promise<unknown>;
}

/** The Redis commands the owning side needs (the shared publisher connection). */
interface RunAgentResponder {
  rpush(key: string, value: string): Promise<unknown>;
  expire(key: string, seconds: number): Promise<unknown>;
}

/** Publishes on a channel; resolves to how many subscriber connections got it. */
interface RunAgentPublisher {
  publish(channel: string, message: string): Promise<unknown>;
}

/** A dedicated connection a caller blocks on; `disconnect` ends a pending BLPOP. */
interface RunAgentBlockingClient {
  blpop(key: string, timeoutSec: number): Promise<[string, string] | null>;
  disconnect(): void;
}

interface RunAgentListenerLog {
  warn(message: string, context?: Record<string, unknown>): void;
}

/**
 * Answer relayed requests for turns this worker owns. `sub` may already carry
 * other channels; messages for them are ignored here. Requests for a turn this
 * worker does not own are left for its owner.
 */
export async function attachRunAgentRequestListener(
  sub: RunAgentSubscriber,
  registry: Pick<RunAgentTurnRegistry, "get">,
  responder: RunAgentResponder,
  log: RunAgentListenerLog,
  /** Verifies each request's turn token; null refuses every relayed request. */
  turnTokenKey: Uint8Array | null,
  heartbeatIntervalMs: number = RUN_AGENT_HEARTBEAT_INTERVAL_MS,
): Promise<void> {
  const inFlight = new Map<string, AbortController>();
  const respond = async (requestId: string, message: RunAgentResponseMessage) => {
    const key = responseKey(requestId);
    await responder.rpush(key, JSON.stringify(message));
    await responder.expire(key, RUN_AGENT_RESPONSE_TTL_SEC);
  };

  sub.on("message", (channel: string, raw: string) => {
    if (channel !== RUN_AGENT_REQUEST_CHANNEL) return;
    const message = parseRunAgentRequestMessage(raw);
    if (!message) {
      log.warn("ignored malformed run_agent request", { channel });
      return;
    }
    if (message.kind === "cancel") {
      inFlight.get(message.requestId)?.abort();
      return;
    }
    const handler = registry.get(message.turnMessageId);
    if (!handler) return;
    if (!verifyRunAgentTurnToken(turnTokenKey, message, message.turnToken)) {
      log.warn("refused run_agent request without a valid turn token", { turn_message_id: message.turnMessageId });
      void (async () => {
        await respond(message.requestId, { kind: "accepted" });
        await respond(message.requestId, {
          kind: "outcome",
          outcome: { ok: false, error: "run_agent is not available for this chat." },
        });
      })().catch(() => undefined);
      return;
    }
    const controller = new AbortController();
    inFlight.set(message.requestId, controller);
    const heartbeat = setInterval(() => {
      void respond(message.requestId, { kind: "heartbeat" }).catch(() => undefined);
    }, heartbeatIntervalMs);
    heartbeat.unref?.();
    void (async () => {
      try {
        await respond(message.requestId, { kind: "accepted" });
        const outcome = await runLocal(handler, message, message.request, controller.signal);
        await respond(message.requestId, { kind: "outcome", outcome });
      } catch (error) {
        log.warn("run_agent relay response failed", {
          request_id: message.requestId,
          error: error instanceof Error ? error.name : typeof error,
        });
      } finally {
        clearInterval(heartbeat);
        inFlight.delete(message.requestId);
      }
    })();
  });
  await sub.subscribe(RUN_AGENT_REQUEST_CHANNEL);
}

export interface RunAgentCaller {
  call(scope: RunAgentTurnScope, request: RunAgentCall, signal: AbortSignal): Promise<RunAgentOutcome>;
}

/**
 * Call `run_agent` for one turn: on this process's handler when it owns the
 * turn, otherwise through Redis. `registry` is absent in a process that never
 * owns turns (the stdio MCP server).
 */
export function createRunAgentCaller(deps: {
  registry?: Pick<RunAgentTurnRegistry, "get">;
  /** Signs relayed requests; absent in a process that gets each turn's token from its scope. */
  turnTokenKey?: Uint8Array | null;
  publisher: RunAgentPublisher;
  openBlockingClient(): RunAgentBlockingClient;
  createRequestId?: () => string;
  ackTimeoutSec?: number;
  heartbeatTimeoutSec?: number;
}): RunAgentCaller {
  return {
    async call(scope, request, signal) {
      const local = deps.registry?.get(scope.turnMessageId);
      if (local) return runLocal(local, scope, request, signal);
      if (signal.aborted) return { ok: false, error: RUN_AGENT_CANCELLED_ERROR };

      const requestId = (deps.createRequestId ?? randomUUID)();
      const client = deps.openBlockingClient();
      const cancel = () => {
        void deps.publisher
          .publish(RUN_AGENT_REQUEST_CHANNEL, JSON.stringify({ kind: "cancel", requestId }))
          .catch(() => undefined);
      };
      const onAbort = () => {
        cancel();
        client.disconnect();
      };
      signal.addEventListener("abort", onAbort, { once: true });
      try {
        const receivers = await deps.publisher.publish(
          RUN_AGENT_REQUEST_CHANNEL,
          JSON.stringify({
            kind: "run",
            requestId,
            sessionId: scope.sessionId,
            turnMessageId: scope.turnMessageId,
            turnToken: deps.turnTokenKey ? signRunAgentTurnToken(deps.turnTokenKey, scope) : scope.turnToken,
            request,
          }),
        );
        const unreachable = (lostMidRun: boolean): RunAgentOutcome => ({
          ok: false,
          error: isRunAgentWait(request)
            ? RUN_AGENT_WAIT_OWNER_GONE_ERROR
            : lostMidRun
              ? RUN_AGENT_OWNER_LOST_ERROR
              : RUN_AGENT_OWNER_GONE_ERROR,
        });
        if (Number(receivers) === 0) return unreachable(false);
        let accepted = false;
        for (;;) {
          // A wait's owner is judged by the heartbeat window from the first pop: a late
          // accept is a busy owner, not a gone one, and a wrong "gone" would re-run the work.
          const timeoutSec =
            accepted || isRunAgentWait(request)
              ? (deps.heartbeatTimeoutSec ?? RUN_AGENT_HEARTBEAT_TIMEOUT_SEC)
              : (deps.ackTimeoutSec ?? RUN_AGENT_ACK_TIMEOUT_SEC);
          let popped: [string, string] | null;
          try {
            popped = await client.blpop(responseKey(requestId), timeoutSec);
          } catch (error) {
            if (signal.aborted) return { ok: false, error: RUN_AGENT_CANCELLED_ERROR };
            throw error;
          }
          if (signal.aborted) return { ok: false, error: RUN_AGENT_CANCELLED_ERROR };
          if (popped === null) {
            // Giving up: an owner that is only slow stops this call (a start not yet launched, or a wait).
            cancel();
            return unreachable(accepted);
          }
          const message = parseRunAgentResponseMessage(popped[1]);
          if (!message) continue;
          if (message.kind === "outcome") return message.outcome;
          accepted = true;
        }
      } finally {
        signal.removeEventListener("abort", onAbort);
        client.disconnect();
      }
    },
  };
}

/**
 * One worker's side of the relay: answer relayed requests for the turns it owns
 * and build the caller its turns use. Relayed requests carry a per-turn HMAC
 * token, so Redis access alone cannot start children; without the key no relayed
 * call can be verified, so `caller` is absent and the tool is not offered at all.
 */
export async function startRunAgentRelay(deps: {
  subscriber: RunAgentSubscriber;
  /** The shared publisher; `duplicate()` opens each caller's blocking connection. */
  publisher: RunAgentPublisher & RunAgentResponder & { duplicate(): RunAgentBlockingClient };
  log: RunAgentListenerLog;
}): Promise<{ registry: RunAgentTurnRegistry; caller: RunAgentCaller | undefined }> {
  const registry = createRunAgentTurnRegistry();
  const turnTokenKey = runAgentTurnTokenKeyFromEnv();
  await attachRunAgentRequestListener(deps.subscriber, registry, deps.publisher, deps.log, turnTokenKey);
  if (!turnTokenKey) {
    deps.log.warn(
      "run_agent disabled: SOMIC_SECRET_ENC_KEY is not configured, so relayed sub-agent calls cannot be signed",
    );
    return { registry, caller: undefined };
  }
  const caller = createRunAgentCaller({
    registry,
    turnTokenKey,
    publisher: deps.publisher,
    openBlockingClient: () => deps.publisher.duplicate(),
  });
  return { registry, caller };
}
