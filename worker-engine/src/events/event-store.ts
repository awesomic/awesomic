/**
 * Event persistence layer.
 * Persists every EventEnvelope to the `run_events` table in PostgreSQL.
 */

import type { PgPool } from "@/db/pool.ts";
import type { EventEnvelope } from "@/shared/index.ts";
import { DatabaseError } from "@/shared/index.ts";

export interface EventStore {
  /** Persist an event envelope to the database. */
  persist(envelope: EventEnvelope): Promise<void>;

  /** Load all events for a run, ordered by sequence number. */
  loadByRun(runId: string, afterSeq?: number): Promise<EventEnvelope[]>;
}

export function createEventStore(pool: PgPool): EventStore {
  return {
    async persist(envelope: EventEnvelope): Promise<void> {
      try {
        await pool.query(
          `INSERT INTO run_events (id, run_id, seq, type, payload, created_at)
           VALUES ($1, $2, $3, $4, $5, $6)
           ON CONFLICT (run_id, seq) DO NOTHING`,
          [
            envelope.id,
            envelope.run_id,
            envelope.seq,
            envelope.type,
            JSON.stringify(envelope.payload),
            envelope.created_at,
          ],
        );
      } catch (err: unknown) {
        throw new DatabaseError(
          `Failed to persist event ${envelope.id} for run ${envelope.run_id}`,
          err instanceof Error ? err : undefined,
        );
      }
    },

    async loadByRun(runId: string, afterSeq = 0): Promise<EventEnvelope[]> {
      try {
        const result = await pool.query<{
          id: string;
          run_id: string;
          seq: number;
          type: string;
          payload: Record<string, unknown>;
          created_at: Date;
        }>(
          `SELECT id, run_id, seq, type, payload, created_at
           FROM run_events
           WHERE run_id = $1 AND seq > $2
           ORDER BY seq ASC`,
          [runId, afterSeq],
        );

        return result.rows.map((row) => ({
          id: row.id,
          run_id: row.run_id,
          seq: row.seq,
          type: row.type as EventEnvelope["type"],
          payload: row.payload,
          created_at: row.created_at,
        }));
      } catch (err: unknown) {
        throw new DatabaseError(`Failed to load events for run ${runId}`, err instanceof Error ? err : undefined);
      }
    },
  };
}
