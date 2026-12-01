/**
 * Append-only audit/event log for the DigitalOcean runtime. Every payload is
 * funneled through the encoded-aware secret redactor BEFORE the INSERT, so no
 * caller can write a DO PAT / runtime token / model key into a row (RFC line 415,
 * §5 #14 redact-at-the-owning-boundary). `seq` is a strict per-server ordering;
 * (runtime_server_id, seq) is UNIQUE, so a re-emit cannot double-write.
 *
 * The known-secret set is supplied at construction (a closure over live config)
 * so the redactor always has the current secret values to value-match.
 */

import type { PgPool } from "@/db/pool.ts";
import { createLogger } from "@/shared/logger.ts";
import { redactRuntimeEventPayload } from "./redact-runtime-secrets.ts";
import type { RuntimeEventType } from "./runtime-wire.ts";

const log = createLogger("runtime-event-store");

const APPEND_MAX_ATTEMPTS = 4;

export interface RuntimeEventRow {
  id: string;
  runtime_server_id: string;
  seq: number;
  type: RuntimeEventType;
  payload: Record<string, unknown>;
  actor_user_id: string | null;
  created_at: Date;
}

export interface AppendRuntimeEventInput {
  serverId: string;
  type: RuntimeEventType;
  payload?: unknown;
  actorUserId?: string | null;
}

const EVENT_COLS = "id, runtime_server_id, seq, type, payload, actor_user_id, created_at";

function isUniqueViolation(err: unknown): boolean {
  return typeof err === "object" && err !== null && (err as { code?: string }).code === "23505";
}

function mapEvent(row: Record<string, unknown>): RuntimeEventRow {
  const raw = row.payload;
  return {
    ...(row as unknown as RuntimeEventRow),
    seq: Number(row.seq ?? 0),
    payload: (typeof raw === "string" ? JSON.parse(raw) : (raw ?? {})) as Record<string, unknown>,
  };
}

export interface RuntimeEventStore {
  append(input: AppendRuntimeEventInput): Promise<RuntimeEventRow | null>;
  /** `types` filters in SQL — a spammy type must not eat the LIMIT window. */
  list(serverId: string, opts?: { limit?: number; types?: readonly RuntimeEventType[] }): Promise<RuntimeEventRow[]>;
}

export function createRuntimeEventStore(
  pool: PgPool,
  knownSecrets: () => readonly string[] = () => [],
): RuntimeEventStore {
  return {
    async append(input) {
      const redacted = redactRuntimeEventPayload(input.payload ?? {}, knownSecrets());
      // A transaction-scoped advisory lock keyed on the server id SERIALIZES the
      // MAX(seq)+1 read+insert per server, so concurrent appends (e.g. the billing
      // webhook and the provisioning daemon touching one server) cannot compute
      // the same seq and lose an audit row to the (server, seq) unique index. The
      // retry is only a backstop for a transient DB error. Audit writes stay
      // best-effort (a lifecycle/billing flow is never failed by a log write), so
      // a genuine DB failure logs at ERROR rather than throwing into the caller.
      const client = await pool.connect();
      try {
        for (let attempt = 0; attempt < APPEND_MAX_ATTEMPTS; attempt++) {
          try {
            await client.query("BEGIN");
            await client.query("SELECT pg_advisory_xact_lock(hashtext($1))", [input.serverId]);
            const { rows } = await client.query(
              `INSERT INTO runtime_events (runtime_server_id, seq, type, payload, actor_user_id)
               VALUES (
                 $1,
                 (SELECT COALESCE(MAX(seq), 0) + 1 FROM runtime_events WHERE runtime_server_id = $1),
                 $2, $3::jsonb, $4
               )
               RETURNING ${EVENT_COLS}`,
              [input.serverId, input.type, JSON.stringify(redacted), input.actorUserId ?? null],
            );
            await client.query("COMMIT");
            return rows[0] ? mapEvent(rows[0]) : null;
          } catch (err) {
            await client.query("ROLLBACK").catch(() => {});
            if (isUniqueViolation(err) && attempt < APPEND_MAX_ATTEMPTS - 1) continue;
            log.error("runtime event append failed", {
              server_id: input.serverId,
              type: input.type,
              error: err instanceof Error ? err.message : String(err),
            });
            return null;
          }
        }
        return null;
      } finally {
        client.release();
      }
    },

    async list(serverId, opts) {
      const limit = Math.min(Math.max(opts?.limit ?? 100, 1), 500);
      const params: unknown[] = [serverId];
      let typeFilter = "";
      if (opts?.types) {
        params.push([...opts.types]);
        typeFilter = ` AND type = ANY($${params.length})`;
      }
      params.push(limit);
      const { rows } = await pool.query(
        `SELECT ${EVENT_COLS} FROM runtime_events
         WHERE runtime_server_id = $1${typeFilter}
         ORDER BY seq DESC LIMIT $${params.length}`,
        params,
      );
      return rows.map(mapEvent);
    },
  };
}
