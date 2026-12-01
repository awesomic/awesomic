/**
 * Numbering a chat's transcript row from a worker that does not run its live turn.
 *
 * While a turn runs, its worker numbers the chat's transcript rows
 * (`agent_messages.seq`) from an in-memory counter that is ahead of what is
 * stored: replies are stored when the turn ends, and every event is numbered
 * before it is saved. Any other row written into the chat during that turn — a
 * question card and its waiting row, the person's answer, the running or
 * queued row after it — must take its number from the same counter
 * (`AgentExternalEventRegistry`). Numbered from the table instead
 * (`MAX(seq) + 1`), it gets a number the turn already gave, or is about to
 * give, to one of its own rows: either the write fails on
 * `agent_messages_seq_per_session`, or the turn's row is silently dropped.
 *
 * The counter lives only in the worker that runs the turn, but the
 * studio-tools broker and the answer route are stateless and Caddy spreads
 * them over every worker. This relay asks the worker that runs the turn to
 * number the rows (`reserve`, `emit`) and to hand committed rows to the turn's
 * ordered event stream (`publish`), exactly as an in-process caller does. When
 * every worker confirms it runs no turn for the chat, the caller numbers from
 * the table, as before. A worker that runs the turn but fails to number the
 * row fails the write, as it would in-process: the table is known to be wrong.
 *
 * - Request: one PUBLISH every worker hears; PUBLISH reports how many did.
 * - Response: every worker that heard it pushes one reply onto a per-request
 *   list the caller BLPOPs: the owner its result, the others "not mine". The
 *   caller numbers from the table only once every listener said "not mine".
 *   When that cannot be confirmed (nobody heard it, Redis refused it, or a
 *   listener stayed silent until the deadline) the write fails instead: a
 *   guess would bring back the collision. An owner that receives a request
 *   too close to its deadline answers without acting.
 * - A request carries an HMAC over its payload, keyed from the server secret,
 *   so a process that can reach Redis but holds no key cannot write into a
 *   chat's live turn. Without the key there is no relay at all.
 */

import { createHmac, randomUUID, timingSafeEqual } from "node:crypto";
import type { AgentExternalEventInput, AgentExternalEventRegistry } from "@/agent/event-registry.ts";
import { deriveSomicSecretSubkey, SOMIC_SECRET_ENC_KEY_ENV } from "@/secrets/key-material.ts";
import { DatabaseError } from "@/shared/index.ts";
import type { AgentEventEnvelope, AgentEventPayload } from "@/shared/types/events.ts";

const LIVE_TURN_RELAY_REQUEST_CHANNEL = "agent-live-turn:request";
const LIVE_TURN_RELAY_RESPONSE_KEY_PREFIX = "agent-live-turn:response:";
const LIVE_TURN_RELAY_KEY_INFO = "agent-live-turn-relay-v1";
/** How long a caller waits for every worker to reply. */
const LIVE_TURN_RELAY_TIMEOUT_MS = 2_000;
/**
 * An owner that receives a request this close to its caller's deadline answers
 * without acting, so a row it numbers is never left behind by a caller that
 * already gave up and failed the write.
 */
const LIVE_TURN_RELAY_DEADLINE_MARGIN_MS = 1_000;
/** Shortest BLPOP wait; Redis reads 0 as "forever". */
const MIN_BLPOP_TIMEOUT_SEC = 0.05;
/** A response list nobody reads expires on its own. */
const LIVE_TURN_RELAY_RESPONSE_TTL_SEC = 60;
/** Reservations a worker keeps for their `publish`; a caller publishes within seconds of reserving. */
const MAX_HELD_REMOTE_RESERVATIONS = 1_000;
/**
 * While a session's turn is registered on a worker, that worker keeps this key
 * alive, so a caller can tell "every listener said not mine" from "the turn's
 * worker did not hear the request" (its subscriber is reconnecting). A worker
 * that dies stops refreshing it, and the key lapses with its turn.
 */
const LIVE_TURN_OWNER_KEY_PREFIX = "agent-live-turn:owner:";
const LIVE_TURN_OWNER_KEY_TTL_MS = 15_000;
const LIVE_TURN_OWNER_KEY_REFRESH_MS = 5_000;
/**
 * Delete an owner key only while it still names this worker, so a late delete
 * from the previous turn's worker never removes the next turn's key.
 */
const DELETE_OWN_OWNER_KEY_SCRIPT =
  "if redis.call('get', KEYS[1]) == ARGV[1] then return redis.call('del', KEYS[1]) end return 0";
/**
 * Refresh an owner key only while it is absent (lapsed, e.g. after a Redis
 * outage) or still names this worker, so the previous turn's worker never
 * takes the key back from the next turn's.
 */
const REFRESH_OWN_OWNER_KEY_SCRIPT =
  "local owner = redis.call('get', KEYS[1]) if owner == false or owner == ARGV[1] then return redis.call('set', KEYS[1], ARGV[1], 'PX', ARGV[2]) end return 0";

/**
 * The rows another worker writes into a live turn: the question card, its
 * lifecycle rows, and the person's answer. Anything else is refused, so a new
 * relayed row type is admitted here on purpose.
 */
const RELAYED_EVENT_TYPES = ["agent_question", "lifecycle", "agent_answer"] as const;
const RELAYED_EVENT_ROLES = ["user", "assistant", "system"] as const;
const LIVE_TURN_RELAY_OPS = ["reserve", "emit", "publish"] as const;

/** A row written through the relay; its id is how the owner finds the reservation again. */
export type LiveTurnEventInput = AgentExternalEventInput & { id: string };

type LiveTurnRelayOp = (typeof LIVE_TURN_RELAY_OPS)[number];

interface LiveTurnRelayRequest {
  requestId: string;
  /** Epoch ms after which the caller no longer waits. */
  deadline: number;
  op: LiveTurnRelayOp;
  sessionId: string;
  inputs: LiveTurnEventInput[];
}

/** The owner's numbering of one relayed row. */
interface LiveTurnSlot {
  seq: number;
  createdAt: string;
}

type LiveTurnRelayReply =
  | { owner: false }
  | { owner: true; ok: true; slots: LiveTurnSlot[] }
  | { owner: true; ok: false };

export interface AgentLiveTurnRelay {
  /**
   * The owner's slots for `inputs`, in order, or null when every worker confirmed it runs no turn
   * for the session. Throws when the turn's worker cannot number the rows or cannot be confirmed
   * (`publish` returns null instead: the caller then shows the rows itself).
   */
  request(
    op: LiveTurnRelayOp,
    sessionId: string,
    inputs: readonly LiveTurnEventInput[],
  ): Promise<LiveTurnSlot[] | null>;
}

/** Where a writer finds the live turn: this worker's registry, then the relay. */
export interface LiveTurnWriters {
  eventRegistry?: AgentExternalEventRegistry;
  liveTurnRelay?: AgentLiveTurnRelay;
}

export interface LiveTurnReservation {
  /** Envelopes numbered by the live turn, in input order; nothing is stored or shown yet. */
  envelopes: AgentEventEnvelope[];
  /** Hand the committed envelopes to the live turn's ordered stream; false when the turn is gone. */
  publish(committed: readonly AgentEventEnvelope[]): Promise<boolean>;
}

function envelopeFromSlot(sessionId: string, input: LiveTurnEventInput, slot: LiveTurnSlot): AgentEventEnvelope {
  return {
    id: input.id,
    session_id: sessionId,
    seq: slot.seq,
    role: input.role,
    message_type: input.type,
    content: input.content,
    parent_id: input.parentId ?? null,
    subagent_id: input.subagentId ?? null,
    created_at: new Date(slot.createdAt),
  };
}

/**
 * Number `inputs` on the session's live turn, wherever it runs; null when every
 * worker confirmed it runs none, so the caller numbers from the table. Throws
 * when the turn's worker cannot be reached or confirmed.
 */
export async function reserveOnLiveTurn(
  writers: LiveTurnWriters,
  sessionId: string,
  inputs: readonly LiveTurnEventInput[],
): Promise<LiveTurnReservation | null> {
  const registry = writers.eventRegistry;
  if (registry?.has(sessionId)) {
    const envelopes = inputs.map((input) => registry.reserve(sessionId, input));
    if (envelopes.every((envelope): envelope is AgentEventEnvelope => envelope !== null)) {
      return { envelopes, publish: async (committed) => registry.publishReserved(sessionId, committed) };
    }
  }
  const relay = writers.liveTurnRelay;
  if (!relay) return null;
  const slots = await relay.request("reserve", sessionId, inputs);
  if (!slots) return null;
  return {
    envelopes: inputs.map((input, index) => envelopeFromSlot(sessionId, input, slots[index] as LiveTurnSlot)),
    publish: async () => (await relay.request("publish", sessionId, inputs)) !== null,
  };
}

/**
 * Write `input` through the session's live turn, wherever it runs: the turn
 * numbers, stores and shows it. Null when every worker confirmed it runs no
 * turn; throws when the turn's worker cannot be reached or confirmed.
 */
export async function emitOnLiveTurn(
  writers: LiveTurnWriters,
  sessionId: string,
  input: LiveTurnEventInput,
): Promise<AgentEventEnvelope | null> {
  const local = writers.eventRegistry?.emit(sessionId, input);
  if (local) return local;
  const slots = await writers.liveTurnRelay?.request("emit", sessionId, [input]);
  return slots?.[0] ? envelopeFromSlot(sessionId, input, slots[0]) : null;
}

/** A subscriber connection (ioredis in subscriber mode); it may carry other channels. */
interface LiveTurnRelaySubscriber {
  on(event: "message", listener: (channel: string, message: string) => void): unknown;
  subscribe(channel: string): Promise<unknown>;
}

/** A dedicated connection a caller blocks on. */
interface LiveTurnRelayBlockingClient {
  blpop(key: string, timeoutSec: number): Promise<[string, string] | null>;
  disconnect(): void;
}

/**
 * The shared publisher: PUBLISH for requests, RPUSH for replies, SET/GET and a compare-and-delete
 * script for owner keys, `duplicate()` for a caller's BLPOP.
 */
interface LiveTurnRelayPublisher {
  publish(channel: string, message: string): Promise<unknown>;
  rpush(key: string, value: string): Promise<unknown>;
  expire(key: string, seconds: number): Promise<unknown>;
  set(key: string, value: string, mode: "PX", ttlMs: number): Promise<unknown>;
  get(key: string): Promise<string | null>;
  eval(script: string, numKeys: number, key: string, ...args: string[]): Promise<unknown>;
  duplicate(): LiveTurnRelayBlockingClient;
}

interface LiveTurnRelayLog {
  warn(message: string, context?: Record<string, unknown>): void;
}

function liveTurnRelayKeyFromEnv(): Buffer | null {
  try {
    return deriveSomicSecretSubkey(process.env[SOMIC_SECRET_ENC_KEY_ENV]?.trim(), LIVE_TURN_RELAY_KEY_INFO);
  } catch {
    return null;
  }
}

function sign(key: Uint8Array, payload: string): string {
  return createHmac("sha256", key).update(payload).digest("base64url");
}

function signatureMatches(key: Uint8Array, payload: string, signature: string): boolean {
  const expected = Buffer.from(sign(key, payload), "base64url");
  const supplied = Buffer.from(signature, "base64url");
  return supplied.byteLength === expected.byteLength && timingSafeEqual(supplied, expected);
}

function responseKey(requestId: string): string {
  return `${LIVE_TURN_RELAY_RESPONSE_KEY_PREFIX}${requestId}`;
}

function ownerKey(sessionId: string): string {
  return `${LIVE_TURN_OWNER_KEY_PREFIX}${sessionId}`;
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.length > 0;
}

function isOneOf<T extends string>(members: readonly T[], value: unknown): value is T {
  return typeof value === "string" && (members as readonly string[]).includes(value);
}

function isOptionalNullableString(value: unknown): value is string | null | undefined {
  return value === undefined || value === null || typeof value === "string";
}

function parseJson(raw: string): unknown {
  try {
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

function parseEventInput(value: unknown): LiveTurnEventInput | null {
  const input = asRecord(value);
  if (!input || !isNonEmptyString(input.id)) return null;
  if (!isOneOf(RELAYED_EVENT_ROLES, input.role) || !isOneOf(RELAYED_EVENT_TYPES, input.type)) return null;
  const content = asRecord(input.content);
  if (!content || content.type !== input.type) return null;
  if (!isOptionalNullableString(input.parentId) || !isOptionalNullableString(input.subagentId)) return null;
  return {
    id: input.id,
    role: input.role,
    type: input.type,
    content: content as unknown as AgentEventPayload,
    ...(input.parentId !== undefined ? { parentId: input.parentId } : {}),
    ...(input.subagentId !== undefined ? { subagentId: input.subagentId } : {}),
  };
}

/** The one parse of a relayed request's payload; null for anything malformed. */
function parseLiveTurnRelayRequest(payload: string): LiveTurnRelayRequest | null {
  const record = asRecord(parseJson(payload));
  if (!record || !isNonEmptyString(record.requestId) || typeof record.deadline !== "number") return null;
  if (!isOneOf(LIVE_TURN_RELAY_OPS, record.op) || !isNonEmptyString(record.sessionId)) return null;
  if (!Array.isArray(record.inputs) || record.inputs.length === 0) return null;
  const inputs = record.inputs.map(parseEventInput);
  if (!inputs.every((input): input is LiveTurnEventInput => input !== null)) return null;
  if (record.op === "emit" && inputs.length !== 1) return null;
  return { requestId: record.requestId, deadline: record.deadline, op: record.op, sessionId: record.sessionId, inputs };
}

/** The one parse of a reply; null for anything malformed. */
function parseLiveTurnRelayReply(raw: string, expectedSlots: number): LiveTurnRelayReply | null {
  const record = asRecord(parseJson(raw));
  if (record?.owner === false) return { owner: false };
  if (record?.owner !== true) return null;
  if (record.ok === false) return { owner: true, ok: false };
  if (record.ok !== true || !Array.isArray(record.slots) || record.slots.length !== expectedSlots) return null;
  const slots: LiveTurnSlot[] = [];
  for (const rawSlot of record.slots) {
    const slot = asRecord(rawSlot);
    if (!slot || !Number.isSafeInteger(slot.seq) || typeof slot.createdAt !== "string") return null;
    if (Number.isNaN(Date.parse(slot.createdAt))) return null;
    slots.push({ seq: slot.seq as number, createdAt: slot.createdAt });
  }
  return { owner: true, ok: true, slots };
}

function slotOf(envelope: AgentEventEnvelope): LiveTurnSlot {
  return { seq: envelope.seq, createdAt: envelope.created_at.toISOString() };
}

interface StartLiveTurnRelayDeps {
  registry: AgentExternalEventRegistry;
  subscriber: LiveTurnRelaySubscriber;
  publisher: LiveTurnRelayPublisher;
  log: LiveTurnRelayLog;
}

/**
 * Serve relayed writes for the turns this worker runs and return the caller
 * this worker's own writers use, plus the registry its turns must register in
 * (it keeps their owner keys); `undefined` when the server secret is missing
 * and requests could not be signed.
 */
async function startLiveTurnRelay(
  deps: StartLiveTurnRelayDeps,
): Promise<{ relay: AgentLiveTurnRelay; registry: AgentExternalEventRegistry } | undefined> {
  const key = liveTurnRelayKeyFromEnv();
  if (!key) {
    deps.log.warn(
      "live-turn relay disabled: SOMIC_SECRET_ENC_KEY is not configured, so a row written on another worker during a turn is numbered from the table",
    );
    return undefined;
  }
  const warnOwnerKey = (sessionId: string) => (error: unknown) => {
    deps.log.warn("live-turn owner key write failed", {
      session_id: sessionId,
      err: error instanceof Error ? error.message : String(error),
    });
  };
  const workerId = randomUUID();
  // Sessions whose turn is registered here, by registration count (a recovery re-registers early).
  const liveHere = new Map<string, number>();
  // A turn that registers here claims the key outright (a dead worker's stale key must not block it).
  const claimOwner = (sessionId: string) => {
    void deps.publisher
      .set(ownerKey(sessionId), workerId, "PX", LIVE_TURN_OWNER_KEY_TTL_MS)
      .catch(warnOwnerKey(sessionId));
  };
  const refresh = setInterval(() => {
    for (const sessionId of liveHere.keys()) {
      void deps.publisher
        .eval(REFRESH_OWN_OWNER_KEY_SCRIPT, 1, ownerKey(sessionId), workerId, String(LIVE_TURN_OWNER_KEY_TTL_MS))
        .catch(warnOwnerKey(sessionId));
    }
  }, LIVE_TURN_OWNER_KEY_REFRESH_MS);
  (refresh as { unref?: () => void }).unref?.();
  const registry: AgentExternalEventRegistry = {
    ...deps.registry,
    register(sessionId, emit, reserve, publishReserved) {
      const unregister = deps.registry.register(sessionId, emit, reserve, publishReserved);
      liveHere.set(sessionId, (liveHere.get(sessionId) ?? 0) + 1);
      claimOwner(sessionId);
      let ended = false;
      return () => {
        unregister();
        if (ended) return;
        ended = true;
        const remaining = (liveHere.get(sessionId) ?? 1) - 1;
        if (remaining > 0) {
          liveHere.set(sessionId, remaining);
          return;
        }
        liveHere.delete(sessionId);
        void deps.publisher
          .eval(DELETE_OWN_OWNER_KEY_SCRIPT, 1, ownerKey(sessionId), workerId)
          .catch(warnOwnerKey(sessionId));
      };
    },
  };

  // Envelopes this worker reserved for another worker, until that worker publishes them.
  const held = new Map<string, AgentEventEnvelope>();
  const heldKey = (sessionId: string, id: string) => `${sessionId}:${id}`;
  const hold = (envelope: AgentEventEnvelope) => {
    held.set(heldKey(envelope.session_id, envelope.id), envelope);
    for (const oldest of held.keys()) {
      if (held.size <= MAX_HELD_REMOTE_RESERVATIONS) break;
      held.delete(oldest);
    }
  };

  /**
   * This worker's reply: its result when it owns the turn (or the reservation), else "not mine".
   * A request past the deadline margin is still answered, but an owner then does nothing.
   */
  const serve = (request: LiveTurnRelayRequest, late: boolean): LiveTurnRelayReply => {
    const { sessionId, inputs } = request;
    if (request.op === "publish") {
      const envelopes = inputs.map((input) => held.get(heldKey(sessionId, input.id)));
      if (!envelopes.every((envelope): envelope is AgentEventEnvelope => envelope !== undefined)) {
        return { owner: false };
      }
      if (late) return { owner: true, ok: false };
      for (const input of inputs) held.delete(heldKey(sessionId, input.id));
      return deps.registry.publishReserved(sessionId, envelopes)
        ? { owner: true, ok: true, slots: [] }
        : { owner: true, ok: false };
    }
    if (!deps.registry.has(sessionId)) return { owner: false };
    if (late) return { owner: true, ok: false };
    if (request.op === "emit") {
      const emitted = deps.registry.emit(sessionId, inputs[0] as LiveTurnEventInput);
      return emitted ? { owner: true, ok: true, slots: [slotOf(emitted)] } : { owner: true, ok: false };
    }
    const reserved = inputs.map((input) => deps.registry.reserve(sessionId, input));
    if (!reserved.every((envelope): envelope is AgentEventEnvelope => envelope !== null)) {
      return { owner: true, ok: false };
    }
    for (const envelope of reserved) hold(envelope);
    return { owner: true, ok: true, slots: reserved.map(slotOf) };
  };

  deps.subscriber.on("message", (channel: string, raw: string) => {
    if (channel !== LIVE_TURN_RELAY_REQUEST_CHANNEL) return;
    const envelope = asRecord(parseJson(raw));
    const payload = envelope?.payload;
    const signature = envelope?.signature;
    if (typeof payload !== "string" || typeof signature !== "string" || !signatureMatches(key, payload, signature)) {
      deps.log.warn("refused an unsigned or malformed live-turn relay request", { channel });
      return;
    }
    const request = parseLiveTurnRelayRequest(payload);
    if (!request) {
      deps.log.warn("ignored a malformed live-turn relay request", { channel });
      return;
    }
    const late = Date.now() > request.deadline - LIVE_TURN_RELAY_DEADLINE_MARGIN_MS;
    let reply: LiveTurnRelayReply;
    try {
      reply = serve(request, late);
    } catch (error) {
      deps.log.warn("live-turn relay request failed on the worker running the turn", {
        session_id: request.sessionId,
        op: request.op,
        err: error instanceof Error ? error.message : String(error),
      });
      reply = { owner: true, ok: false };
    }
    const listKey = responseKey(request.requestId);
    void (async () => {
      await deps.publisher.rpush(listKey, JSON.stringify(reply));
      await deps.publisher.expire(listKey, LIVE_TURN_RELAY_RESPONSE_TTL_SEC);
    })().catch((error: unknown) => {
      deps.log.warn("live-turn relay reply failed", {
        session_id: request.sessionId,
        op: request.op,
        error: error instanceof Error ? error.name : typeof error,
      });
    });
  });
  await deps.subscriber.subscribe(LIVE_TURN_RELAY_REQUEST_CHANNEL);

  /**
   * Which worker runs the turn could not be confirmed: a row is never numbered from the table
   * on a guess, so `reserve` and `emit` fail (retryable); `publish` lets the caller show the rows.
   */
  const ownerUnknown = (
    op: LiveTurnRelayOp,
    sessionId: string,
    reason: string,
    counts: { receivers?: number; notMine?: number } = {},
  ): null => {
    deps.log.warn("live-turn relay could not confirm which worker runs the turn", {
      session_id: sessionId,
      op,
      reason,
      ...(counts.receivers !== undefined ? { receivers: counts.receivers } : {}),
      ...(counts.notMine !== undefined ? { not_mine: counts.notMine } : {}),
    });
    if (op === "publish") return null;
    throw new DatabaseError(`Could not confirm which worker runs session ${sessionId}'s turn`);
  };

  const relay: AgentLiveTurnRelay = {
    async request(op, sessionId, inputs) {
      const requestId = randomUUID();
      const deadline = Date.now() + LIVE_TURN_RELAY_TIMEOUT_MS;
      const payload = JSON.stringify({ requestId, deadline, op, sessionId, inputs });
      let receivers: number;
      try {
        receivers = Number(
          await deps.publisher.publish(
            LIVE_TURN_RELAY_REQUEST_CHANNEL,
            JSON.stringify({ payload, signature: sign(key, payload) }),
          ),
        );
      } catch (error) {
        return ownerUnknown(
          op,
          sessionId,
          `request not sent: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
      // Nobody heard it, not even this worker's own listener (it is reconnecting): ownership is unknown.
      if (!(receivers >= 1)) return ownerUnknown(op, sessionId, "no listener heard the request", { receivers });
      const client = deps.publisher.duplicate();
      try {
        // Every listener PUBLISH counted answers, this worker's own included. Only when all of them
        // said "not mine" does no turn hold the session; a silent one leaves ownership unknown.
        let notMine = 0;
        while (notMine < receivers) {
          const remainingSec = (deadline - Date.now()) / 1000;
          const popped =
            remainingSec > 0
              ? await client.blpop(responseKey(requestId), Math.max(MIN_BLPOP_TIMEOUT_SEC, remainingSec))
              : null;
          if (popped === null) return ownerUnknown(op, sessionId, "a listener did not answer", { receivers, notMine });
          const reply = parseLiveTurnRelayReply(popped[1], op === "publish" ? 0 : inputs.length);
          if (!reply) throw new DatabaseError(`Malformed live-turn relay reply for session ${sessionId}`);
          if (!reply.owner) {
            notMine += 1;
            continue;
          }
          if (reply.ok) return reply.slots;
          // A turn whose stream is gone takes no rows; the caller shows them itself.
          if (op === "publish") return null;
          // The turn is live but could not number the row: the table is known to be wrong here.
          throw new DatabaseError(`The worker running session ${sessionId}'s turn could not number its row`);
        }
        if (op === "publish") return null;
        // Every listener said "not mine", but the turn's worker may be one PUBLISH could not reach.
        let liveOwner: string | null;
        try {
          liveOwner = await deps.publisher.get(ownerKey(sessionId));
        } catch (error) {
          const detail = error instanceof Error ? error.message : String(error);
          return ownerUnknown(op, sessionId, `owner key unreadable: ${detail}`, { receivers, notMine });
        }
        if (liveOwner !== null) {
          return ownerUnknown(op, sessionId, "the turn's worker did not hear the request", { receivers, notMine });
        }
        return null;
      } finally {
        client.disconnect();
      }
    },
  };
  return { relay, registry };
}

/**
 * A writer runtime with this worker's relay attached (unchanged when the relay is disabled).
 * Its `eventRegistry` is the one this worker's turns must register in, so the relay can keep
 * their owner keys.
 */
export async function withLiveTurnRelay<T extends LiveTurnWriters & { eventRegistry: AgentExternalEventRegistry }>(
  runtime: T,
  redis: Omit<StartLiveTurnRelayDeps, "registry">,
): Promise<T> {
  const started = await startLiveTurnRelay({ ...redis, registry: runtime.eventRegistry });
  return started ? { ...runtime, eventRegistry: started.registry, liveTurnRelay: started.relay } : runtime;
}
