/**
 * Monotonic sequence number generator per run.
 * Uses Redis INCR on key `seq:run:{run_id}` for atomic, monotonically
 * increasing sequence numbers across distributed workers.
 */

import type Redis from "ioredis";

export interface SeqGenerator {
  /** Get next sequence number for a run. Atomic and monotonic. */
  next(runId: string): Promise<number>;

  /** Get current sequence number for a run (without incrementing). */
  current(runId: string): Promise<number>;

  /** Reset sequence counter for a run (for cleanup). */
  reset(runId: string): Promise<void>;
}

function seqKey(runId: string): string {
  return `seq:run:${runId}`;
}

export function createSeqGenerator(redis: Redis): SeqGenerator {
  return {
    async next(runId: string): Promise<number> {
      const seq = await redis.incr(seqKey(runId));
      return seq;
    },

    async current(runId: string): Promise<number> {
      const val = await redis.get(seqKey(runId));
      return val ? parseInt(val, 10) : 0;
    },

    async reset(runId: string): Promise<void> {
      await redis.del(seqKey(runId));
    },
  };
}
