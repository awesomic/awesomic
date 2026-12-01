// worker-engine/src/sandbox/proxy/spend-reservation.ts
//
// Durable, atomic, FAIL-CLOSED per-session spend ledger for sbx_ (Vercel-sandbox
// / thin) LLM turns. The broker swaps a sandbox token for the REAL upstream key,
// so a runaway agent could otherwise bill the account past any budget. Per-request
// cost is UNKNOWN at admission, and parallel subagent inferences must NOT each
// independently overshoot the cap. So admission RESERVES a conservative estimate;
// concurrent requests then consume shared headroom, which bounds true overshoot to
// ~one request per cap boundary (the boundary key is the session_id).
//
// Bound proof: a request is admitted only while committed + reserved < cap, and
// admitting adds RESERVE to reserved. Reservations accumulate, so the count of
// requests admitted past the boundary before committed + reserved >= cap latches
// is ~1 — overshoot does NOT scale with concurrency. The guarantee holds only when
// RESERVE >= the request's true cost, so the caller sizes RESERVE per request to
// its cost ceiling (max_tokens x the model's output rate) rather than a flat value;
// with a flat RESERVE << actual cost, N requests each ~RESERVE-sized would admit and
// then each bill its full cost, blowing past the cap. A default per-session inflight
// ceiling (applied whenever a cap is active) is the belt-and-suspenders bound so
// overshoot can never scale even if an estimate is low.
//
// Contrast rate-limit.ts (fails OPEN): the spend ledger fails CLOSED — a Redis
// outage denies `ledger_unavailable` rather than letting unbilled spend through,
// because this is the account-drain guard of last resort on the paid path.
//
// Money is stored as INTEGER micro-USD (µ$ = round(usd * 1e6)) to avoid float
// drift across accumulate/subtract — never HINCRBYFLOAT.

import type { Redis } from "ioredis";

export function usdToMicros(usd: number): number {
  return Math.round(usd * 1_000_000);
}

export function microsToUsd(micros: number): number {
  return micros / 1_000_000;
}

/** Ledger TTL: reservations self-expire so a crashed worker can't wedge a session
 *  forever even if the reaper never runs; well past any realistic turn lifetime. */
export const SPEND_LEDGER_TTL_MS = 24 * 60 * 60 * 1_000;

function numEnv(name: string, fallback: number): number {
  const raw = process.env[name];
  const n = raw ? Number(raw) : Number.NaN;
  return Number.isFinite(n) && n > 0 ? n : fallback;
}

/** How long a reservation is honored before the reaper may release it (turn +
 *  grace). Comfortably exceeds a single anthropic call (incl. long streamed
 *  output). A capture that never arrives (crashed turn, dropped stream) is swept. */
export const SPEND_RESERVE_TTL_MS = numEnv("SANDBOX_SPEND_RESERVE_TTL_MS", 30 * 60 * 1_000);

export const SPEND_LEDGER_KEY_PREFIX = "sandbox:spend:ledger:";
export const SPEND_RESERVATION_KEY_PREFIX = "sandbox:spend:resv:";
/** Per-session set of attempt_ids already settled (committed/released) — makes
 *  settle idempotent even after the reaper has removed the reservation row, so a
 *  late commit credits real cost exactly once and can't double-count. */
export const SPEND_SETTLED_KEY_PREFIX = "sandbox:spend:settled:";
/** Set of session ids with outstanding reservations — the reaper's work list. */
export const SPEND_ACTIVE_SET_KEY = "sandbox:spend:active";

export type ReserveDenyReason = "over_budget" | "too_many_inflight" | "ledger_unavailable";

export interface LedgerState {
  committedMicros: number;
  reservedMicros: number;
  inflightCount: number;
}

export interface ReserveInput {
  sessionId: string;
  /** = attempt_id; makes reserve idempotent so a retried admission never
   *  double-reserves the same request. */
  requestId: string;
  capMicros: number;
  reserveMicros: number;
  /** Hard concurrency bound per boundary; <0 disables. */
  maxInflight: number;
  reserveTtlMs?: number;
}

export interface ReserveResult {
  ok: boolean;
  reason: ReserveDenyReason | null;
  ledger: LedgerState;
}

/**
 * Pure admission rule — the exact logic the reserve Lua runs, extracted so the
 * decision is unit-testable without Redis. DENY over_budget takes precedence over
 * too_many_inflight (matches the spec ordering). `cap`/`maxInflight` < 0 disable
 * that check.
 */
export function decideReservation(
  state: LedgerState,
  capMicros: number,
  maxInflight: number,
): { admit: boolean; reason: ReserveDenyReason | null } {
  if (capMicros >= 0 && state.committedMicros + state.reservedMicros >= capMicros) {
    return { admit: false, reason: "over_budget" };
  }
  if (maxInflight >= 0 && state.inflightCount >= maxInflight) {
    return { admit: false, reason: "too_many_inflight" };
  }
  return { admit: true, reason: null };
}

// Atomic check-and-reserve. Idempotent on requestId. Over-budget is checked
// BEFORE inflight so a wedged session reports the money boundary first.
//   KEYS: 1=ledger hash  2=reservation hash  3=active set
//   ARGV: 1=requestId 2=reserveMicros 3=capMicros 4=maxInflight
//         5=sessionId 6=expiresAtMs 7=ledgerTtlMs
const RESERVE_LUA = `
local existing = redis.call('HGET', KEYS[2], ARGV[1])
local committed = tonumber(redis.call('HGET', KEYS[1], 'committed') or '0')
local reserved = tonumber(redis.call('HGET', KEYS[1], 'reserved') or '0')
local inflight = tonumber(redis.call('HGET', KEYS[1], 'inflight') or '0')
if existing then
  return {1, 'ok', committed, reserved, inflight}
end
local cap = tonumber(ARGV[3])
local maxInflight = tonumber(ARGV[4])
if cap >= 0 and (committed + reserved) >= cap then
  return {0, 'over_budget', committed, reserved, inflight}
end
if maxInflight >= 0 and inflight >= maxInflight then
  return {0, 'too_many_inflight', committed, reserved, inflight}
end
reserved = reserved + tonumber(ARGV[2])
inflight = inflight + 1
redis.call('HSET', KEYS[1], 'committed', committed, 'reserved', reserved, 'inflight', inflight)
redis.call('HSET', KEYS[2], ARGV[1], ARGV[2] .. ';' .. ARGV[6])
redis.call('SADD', KEYS[3], ARGV[5])
redis.call('PEXPIRE', KEYS[1], tonumber(ARGV[7]))
redis.call('PEXPIRE', KEYS[2], tonumber(ARGV[7]))
return {1, 'ok', committed, reserved, inflight}
`;

// Finalize (commit) or abort (release) a reservation. Idempotent via a settled
// marker so it applies exactly once. `actualMicros` = 0 for a release. The reaper
// now floors a reaped reservation AND stamps its settled marker (REAP_LUA), so a
// commit arriving after the reap short-circuits at the marker check below and
// no-ops — `committed` stays at the reaped floor, never double-billed on top of it
// (MEDIUM: reaped turns used to escape the committed total → cap slippage).
//   KEYS: 1=ledger  2=reservation  3=active set  4=settled markers
//   ARGV: 1=requestId 2=actualMicros 3=sessionId 4=ledgerTtlMs
const SETTLE_LUA = `
if redis.call('HGET', KEYS[4], ARGV[1]) then return {0} end
local resv = redis.call('HGET', KEYS[2], ARGV[1])
local committed = tonumber(redis.call('HGET', KEYS[1], 'committed') or '0')
local reserved = tonumber(redis.call('HGET', KEYS[1], 'reserved') or '0')
local inflight = tonumber(redis.call('HGET', KEYS[1], 'inflight') or '0')
committed = committed + tonumber(ARGV[2])
if resv then
  local sep = string.find(resv, ';')
  local reserveMicros = tonumber(string.sub(resv, 1, sep - 1))
  reserved = reserved - reserveMicros
  if reserved < 0 then reserved = 0 end
  inflight = inflight - 1
  if inflight < 0 then inflight = 0 end
  redis.call('HDEL', KEYS[2], ARGV[1])
end
redis.call('HSET', KEYS[1], 'committed', committed, 'reserved', reserved, 'inflight', inflight)
redis.call('HSET', KEYS[4], ARGV[1], '1')
redis.call('PEXPIRE', KEYS[4], tonumber(ARGV[4]))
if redis.call('HLEN', KEYS[2]) == 0 then redis.call('SREM', KEYS[3], ARGV[3]) end
redis.call('PEXPIRE', KEYS[1], tonumber(ARGV[4]))
return {1}
`;

// Settle a reservation at its OWN reserved amount — the conservative floor for a
// turn that was accepted upstream but then aborted/errored without the broker
// observing a final usage count. Credits the row's reserveMicros as committed so
// the reservation is billed, never reaped as zero (real input spend already left
// the account). Idempotent via the settled marker; if the row is already gone
// (reaped) it credits nothing rather than guess, and just marks settled.
//   KEYS: 1=ledger  2=reservation  3=active set  4=settled markers
//   ARGV: 1=requestId 2=ledgerTtlMs 3=sessionId
const SETTLE_FLOOR_LUA = `
if redis.call('HGET', KEYS[4], ARGV[1]) then return {0} end
local resv = redis.call('HGET', KEYS[2], ARGV[1])
local committed = tonumber(redis.call('HGET', KEYS[1], 'committed') or '0')
local reserved = tonumber(redis.call('HGET', KEYS[1], 'reserved') or '0')
local inflight = tonumber(redis.call('HGET', KEYS[1], 'inflight') or '0')
if resv then
  local sep = string.find(resv, ';')
  local reserveMicros = tonumber(string.sub(resv, 1, sep - 1))
  committed = committed + reserveMicros
  reserved = reserved - reserveMicros
  if reserved < 0 then reserved = 0 end
  inflight = inflight - 1
  if inflight < 0 then inflight = 0 end
  redis.call('HDEL', KEYS[2], ARGV[1])
end
redis.call('HSET', KEYS[1], 'committed', committed, 'reserved', reserved, 'inflight', inflight)
redis.call('HSET', KEYS[4], ARGV[1], '1')
redis.call('PEXPIRE', KEYS[4], tonumber(ARGV[2]))
if redis.call('HLEN', KEYS[2]) == 0 then redis.call('SREM', KEYS[3], ARGV[3]) end
redis.call('PEXPIRE', KEYS[1], tonumber(ARGV[2]))
return {1}
`;

// Settle every EXPIRED reservation for one session at its RESERVED FLOOR. A row
// only survives to the reaper when its turn crashed/wedged AFTER the reserve but
// before any explicit settle (commit/release/floor) — and the reserve is
// immediately followed by the upstream forward (handler.ts), so anthropic may
// already have billed the input. Crediting the reserved floor (not releasing to
// zero) keeps that possibly-real spend on the ledger so a lost settlement can't
// silently zero it and reopen the cap. Proven-not-upstream paths (transport
// error, redirect, 4xx/5xx) release to zero explicitly and never reach here.
// Each reaped row is stamped in the settled markers so a late commit/floor is
// idempotently blocked and cannot double-bill on top of the floor.
//   KEYS: 1=ledger  2=reservation  3=active set  4=settled markers
//   ARGV: 1=nowMs 2=sessionId 3=ledgerTtlMs
const REAP_LUA = `
local all = redis.call('HGETALL', KEYS[2])
local committed = tonumber(redis.call('HGET', KEYS[1], 'committed') or '0')
local reserved = tonumber(redis.call('HGET', KEYS[1], 'reserved') or '0')
local inflight = tonumber(redis.call('HGET', KEYS[1], 'inflight') or '0')
local now = tonumber(ARGV[1])
local released = 0
for i = 1, #all, 2 do
  local reqId = all[i]
  local val = all[i + 1]
  local sep = string.find(val, ';')
  local reserveMicros = tonumber(string.sub(val, 1, sep - 1))
  local expiresAt = tonumber(string.sub(val, sep + 1))
  if expiresAt <= now then
    committed = committed + reserveMicros
    reserved = reserved - reserveMicros
    inflight = inflight - 1
    redis.call('HDEL', KEYS[2], reqId)
    redis.call('HSET', KEYS[4], reqId, '1')
    released = released + 1
  end
end
if reserved < 0 then reserved = 0 end
if inflight < 0 then inflight = 0 end
redis.call('HSET', KEYS[1], 'committed', committed, 'reserved', reserved, 'inflight', inflight)
redis.call('PEXPIRE', KEYS[4], tonumber(ARGV[3]))
if redis.call('HLEN', KEYS[2]) == 0 then redis.call('SREM', KEYS[3], ARGV[2]) end
redis.call('PEXPIRE', KEYS[1], tonumber(ARGV[3]))
return released
`;

function parseLedger(res: unknown): LedgerState {
  const arr = Array.isArray(res) ? res : [];
  return {
    committedMicros: Number(arr[2]) || 0,
    reservedMicros: Number(arr[3]) || 0,
    inflightCount: Number(arr[4]) || 0,
  };
}

export class SpendReservationStore {
  constructor(
    private readonly redis: Redis,
    private readonly now: () => number = Date.now,
    private readonly ledgerTtlMs: number = SPEND_LEDGER_TTL_MS,
  ) {}

  private ledgerKey(sessionId: string): string {
    return SPEND_LEDGER_KEY_PREFIX + sessionId;
  }

  private reservationKey(sessionId: string): string {
    return SPEND_RESERVATION_KEY_PREFIX + sessionId;
  }

  private settledKey(sessionId: string): string {
    return SPEND_SETTLED_KEY_PREFIX + sessionId;
  }

  /** Atomic check-and-reserve. FAILS CLOSED: any Redis error denies
   *  `ledger_unavailable` rather than admitting unbilled spend. */
  async reserve(input: ReserveInput): Promise<ReserveResult> {
    const expiresAt = this.now() + (input.reserveTtlMs ?? SPEND_RESERVE_TTL_MS);
    try {
      const res = await this.redis.eval(
        RESERVE_LUA,
        3,
        this.ledgerKey(input.sessionId),
        this.reservationKey(input.sessionId),
        SPEND_ACTIVE_SET_KEY,
        input.requestId,
        String(input.reserveMicros),
        String(input.capMicros),
        String(input.maxInflight),
        input.sessionId,
        String(expiresAt),
        String(this.ledgerTtlMs),
      );
      const arr = Array.isArray(res) ? res : [];
      const ok = Number(arr[0]) === 1;
      const reason = ok ? null : ((String(arr[1]) || "over_budget") as ReserveDenyReason);
      return { ok, reason, ledger: parseLedger(res) };
    } catch {
      // Fail CLOSED — the paid-path account-drain guard must not leak spend on a
      // Redis blip. Denies until Redis recovers.
      return {
        ok: false,
        reason: "ledger_unavailable",
        ledger: { committedMicros: 0, reservedMicros: 0, inflightCount: 0 },
      };
    }
  }

  /** Finalize a reservation with its actual cost. Idempotent. */
  async commit(sessionId: string, requestId: string, actualMicros: number): Promise<void> {
    await this.settle(sessionId, requestId, Math.max(0, actualMicros));
  }

  /** Abort a reservation without billing (crashed turn / upstream error). Idempotent. */
  async release(sessionId: string, requestId: string): Promise<void> {
    await this.settle(sessionId, requestId, 0);
  }

  /** Settle a reservation at its OWN reserved amount — the conservative floor for a
   *  turn accepted upstream but aborted/errored before a final usage was observed.
   *  Bills the reservation instead of letting the reaper release it as zero. Idempotent. */
  async commitReservedFloor(sessionId: string, requestId: string): Promise<void> {
    try {
      await this.redis.eval(
        SETTLE_FLOOR_LUA,
        4,
        this.ledgerKey(sessionId),
        this.reservationKey(sessionId),
        SPEND_ACTIVE_SET_KEY,
        this.settledKey(sessionId),
        requestId,
        String(this.ledgerTtlMs),
        sessionId,
      );
    } catch {
      // A failed floor-settle leaves the reservation for the reaper on expiry —
      // it self-heals rather than double-billing.
    }
  }

  private async settle(sessionId: string, requestId: string, actualMicros: number): Promise<void> {
    try {
      await this.redis.eval(
        SETTLE_LUA,
        4,
        this.ledgerKey(sessionId),
        this.reservationKey(sessionId),
        SPEND_ACTIVE_SET_KEY,
        this.settledKey(sessionId),
        requestId,
        String(actualMicros),
        sessionId,
        String(this.ledgerTtlMs),
      );
    } catch {
      // A failed settle leaves the reservation to be swept by the reaper on
      // expiry — it self-heals rather than double-billing.
    }
  }

  /** Settle every expired reservation for one session at its reserved floor —
   *  never zero (see REAP_LUA). Returns count settled. */
  async reap(sessionId: string): Promise<number> {
    try {
      const released = await this.redis.eval(
        REAP_LUA,
        4,
        this.ledgerKey(sessionId),
        this.reservationKey(sessionId),
        SPEND_ACTIVE_SET_KEY,
        this.settledKey(sessionId),
        String(this.now()),
        sessionId,
        String(this.ledgerTtlMs),
      );
      return Number(released) || 0;
    } catch {
      return 0;
    }
  }

  /** Sweep every session with outstanding reservations — hang this on the
   *  existing reconciliation cadence. Returns total reservations released. */
  async reapAll(): Promise<number> {
    let total = 0;
    try {
      const sessions = (await this.redis.smembers(SPEND_ACTIVE_SET_KEY)) as string[];
      for (const sessionId of sessions) total += await this.reap(sessionId);
    } catch {
      // Swept next cadence; a scan failure must not throw into the caller loop.
    }
    return total;
  }

  async readLedger(sessionId: string): Promise<LedgerState> {
    try {
      const h = (await this.redis.hgetall(this.ledgerKey(sessionId))) as Record<string, string>;
      return {
        committedMicros: Number(h?.committed) || 0,
        reservedMicros: Number(h?.reserved) || 0,
        inflightCount: Number(h?.inflight) || 0,
      };
    } catch {
      return { committedMicros: 0, reservedMicros: 0, inflightCount: 0 };
    }
  }
}
