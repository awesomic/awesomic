// worker-engine/src/monitoring/brokered-media-ledger.ts
//
// The hand-off between the two host processes that share one media charge: the
// broker observes the upstream spend (sandbox/proxy/brokered-media-usage.ts),
// the agent worker settles it against the turn's billing context. Redis is the
// channel because the broker request and the worker turn are not guaranteed to
// be the same worker replica.
//
// Nothing an agent, provider, or MCP server can write reaches this ledger. Its
// writers are host code reading a response the host's own key paid for: the
// media broker, and the connected-apps service (`connector_usage` charges priced
// from Composio's response). The file keeps its media name to avoid churn; the
// concept is "brokered spend".

import type Redis from "ioredis";
import type { BrokeredMediaCharge, BrokeredMediaKind } from "@/sandbox/proxy/brokered-media-usage.ts";
import { isValidUUID } from "@/shared/index.ts";
import { createLogger } from "@/shared/logger.ts";

const log = createLogger("brokered-media-ledger");

const LEDGER_KEY_PREFIX = "mcp:media-spend:v1:";
const OCCURRENCE_KEY_PREFIX = "mcp:media-spend-occurrence:v1:";
/** Outlives any single turn, including a long video poll and a worker restart. */
const LEDGER_TTL_SECONDS = 24 * 60 * 60;
/** Bounds one session's unsettled charges; a runaway agent cannot grow this without bound. */
const LEDGER_MAX_ENTRIES = 1000;
/** Every kind of host-observed spend the ledger settles. Unknown kinds fail closed. */
const SPEND_KINDS = new Set<BrokeredSpendKind>(["image_gen", "video_gen", "connector_usage"]);

/** Pops every pending entry in one round trip so two settlements cannot both bill it. */
const DRAIN_SCRIPT = "local v = redis.call('LRANGE', KEYS[1], 0, -1); redis.call('DEL', KEYS[1]); return v";

/** Broker media plus host-priced connected-app usage. */
type BrokeredSpendKind = BrokeredMediaKind | "connector_usage";

/** One host-observed, host-priced charge of any brokered spend kind. */
export interface BrokeredSpendCharge extends Omit<BrokeredMediaCharge, "kind"> {
  kind: BrokeredSpendKind;
}

export interface BrokeredMediaLedger {
  /** Records one host-observed charge. Never throws into the proxy hot path. */
  append(input: { sessionId: string; turnId: string; charge: BrokeredSpendCharge }): Promise<void>;
  /** Removes and returns every charge this session has not settled yet. */
  drain(sessionId: string): Promise<BrokeredMediaLedgerEntry[]>;
}

/** Internal Redis-ledger provenance; legacy entries deliberately have no turn. */
export interface BrokeredMediaLedgerEntry {
  charge: BrokeredSpendCharge;
  turnId: string | null;
}

type LedgerRedis = Pick<Redis, "set" | "rpush" | "expire" | "eval">;

export function ledgerKey(sessionId: string): string {
  return `${LEDGER_KEY_PREFIX}${sessionId}`;
}

function occurrenceKey(sessionId: string, occurrenceId: string): string {
  return `${OCCURRENCE_KEY_PREFIX}${sessionId}:${occurrenceId}`;
}

export function createBrokeredMediaLedger(redis: LedgerRedis): BrokeredMediaLedger {
  return {
    async append({ sessionId, turnId, charge }) {
      try {
        if (!isValidUUID(sessionId) || !isValidUUID(turnId)) {
          log.error("brokered media charge observation was not recorded", {
            session_id: sessionId,
            turn_id: turnId,
            kind: charge.kind,
            model: charge.model,
            error: "invalid signed turn scope",
          });
          return;
        }
        // One upstream spend is one charge. A video job polled to completion
        // many times reaches this line once per poll and must settle once.
        const claimed = await redis.set(
          occurrenceKey(sessionId, charge.occurrenceId),
          "1",
          "EX",
          LEDGER_TTL_SECONDS,
          "NX",
        );
        if (claimed !== "OK") return;
        const key = ledgerKey(sessionId);
        const length = await redis.rpush(key, JSON.stringify({ turnId, charge }));
        await redis.expire(key, LEDGER_TTL_SECONDS);
        if (length > LEDGER_MAX_ENTRIES) {
          log.warn("brokered media ledger exceeded its per-session bound", {
            session_id: sessionId,
            turn_id: turnId,
            pending_entries: length,
          });
        }
      } catch (error) {
        // Losing an observation under-bills; failing the proxy response would
        // break a generation the user already paid for upstream.
        log.error("brokered media charge observation was not recorded", {
          session_id: sessionId,
          kind: charge.kind,
          model: charge.model,
          error: String(error),
        });
      }
    },

    async drain(sessionId) {
      const raw = await redis.eval(DRAIN_SCRIPT, 1, ledgerKey(sessionId));
      return parseEntries(raw, sessionId);
    },
  };
}

function parseEntries(raw: unknown, sessionId: string): BrokeredMediaLedgerEntry[] {
  if (!Array.isArray(raw)) return [];
  return raw.flatMap((entry) => {
    const parsed = parseEntry(entry);
    if (parsed) return [parsed];
    log.error("brokered media ledger entry was unreadable", { session_id: sessionId });
    return [];
  });
}

function parseEntry(entry: unknown): BrokeredMediaLedgerEntry | null {
  if (typeof entry !== "string") return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(entry);
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
  const scoped = parsed as Record<string, unknown>;
  if ("turnId" in scoped || "charge" in scoped) {
    if (typeof scoped.turnId !== "string" || !isValidUUID(scoped.turnId) || !scoped.charge) return null;
    const charge = parseCharge(scoped.charge);
    return charge ? { charge, turnId: scoped.turnId } : null;
  }
  // Historical session-key entries were serialized as the raw charge. They
  // retain billing continuity but can never prove an exact-turn UI receipt.
  const charge = parseCharge(parsed);
  return charge ? { charge, turnId: null } : null;
}

function parseCharge(value: unknown): BrokeredSpendCharge | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const { occurrenceId, kind, model, costUsd } = value as Record<string, unknown>;
  if (typeof occurrenceId !== "string" || occurrenceId.length === 0) return null;
  if (typeof kind !== "string" || !SPEND_KINDS.has(kind as BrokeredSpendKind)) return null;
  if (typeof model !== "string" || model.length === 0) return null;
  if (typeof costUsd !== "number" || !Number.isFinite(costUsd) || costUsd < 0) return null;
  return { occurrenceId, kind: kind as BrokeredSpendKind, model, costUsd };
}
