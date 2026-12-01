import type Redis from "ioredis";
import { WorkerError } from "@/shared/index.ts";
import { createLogger } from "@/shared/logger.ts";
import { DEFAULT_WHISPER_TIMEOUT_MS } from "./openai-whisper.ts";

const LOCK_PREFIX = "audio-transcription:";
/**
 * Head-room over the provider call for the database work around it (the
 * duplicate lookup before, the usage insert after).
 */
const LOCK_TTL_MARGIN_MS = 15_000;
/**
 * The lease must outlive the work it guards, or a second delivery of the same
 * idempotency key starts its own transcription while the first is still
 * running. Billing survives that — `insertStandaloneAudioTranscriptionUsage`
 * is `ON CONFLICT` on (user_id, idempotency_key), so exactly one record is
 * kept — but the provider is paid twice for the same audio.
 *
 * So the TTL is derived from the provider timeout rather than written next to
 * it: raising `DEFAULT_WHISPER_TIMEOUT_MS` used to silently shrink this margin
 * to nothing, and nothing in the code said the two numbers were related.
 */
const DEFAULT_LOCK_TTL_MS = DEFAULT_WHISPER_TIMEOUT_MS + LOCK_TTL_MARGIN_MS;
/**
 * A second delivery of the same key waits until any live first call has finished (the provider
 * timeout plus a little database work), so it gets that call's stored result instead of a 409.
 * Kept under Cloudflare's 100 s origin timeout, so the waiter's own answer can still reach the
 * browser; only a holder that crashed without releasing its lease still ends in the 409.
 */
const LOCK_WAIT_MARGIN_MS = 5_000;
const DEFAULT_LOCK_WAIT_MS = DEFAULT_WHISPER_TIMEOUT_MS + LOCK_WAIT_MARGIN_MS;
const DEFAULT_RETRY_DELAY_MS = 50;
const RELEASE_IF_OWNED =
  'if redis.call("get", KEYS[1]) == ARGV[1] then return redis.call("del", KEYS[1]) else return 0 end';
const log = createLogger("audio-transcription-lock");

export interface AudioTranscriptionLock {
  runExclusive<T>(key: string, operation: () => Promise<T>): Promise<T>;
}

export function createRedisIdempotencyLock(
  redis: Pick<Redis, "set" | "eval">,
  options: { ttlMs?: number; waitMs?: number; retryDelayMs?: number } = {},
): AudioTranscriptionLock {
  const ttlMs = options.ttlMs ?? DEFAULT_LOCK_TTL_MS;
  const waitMs = options.waitMs ?? DEFAULT_LOCK_WAIT_MS;
  const retryDelayMs = options.retryDelayMs ?? DEFAULT_RETRY_DELAY_MS;

  return {
    async runExclusive<T>(key: string, operation: () => Promise<T>): Promise<T> {
      const redisKey = `${LOCK_PREFIX}${key}`;
      const token = crypto.randomUUID();
      const deadline = Date.now() + waitMs;

      while ((await redis.set(redisKey, token, "PX", ttlMs, "NX")) !== "OK") {
        if (Date.now() >= deadline) {
          throw new WorkerError(
            "An identical audio transcription is still processing",
            "AUDIO_TRANSCRIPTION_BUSY",
            409,
          );
        }
        await Bun.sleep(retryDelayMs);
      }

      try {
        return await operation();
      } finally {
        try {
          await redis.eval(RELEASE_IF_OWNED, 1, redisKey, token);
        } catch (error) {
          log.warn("Failed to release audio transcription idempotency lock", {
            err: error instanceof Error ? error.message : String(error),
          });
        }
      }
    },
  };
}
