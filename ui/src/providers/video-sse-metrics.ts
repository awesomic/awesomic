/**
 * Recovered video SSE reconnects were previously visible only as
 * `console.warn`-derived Sentry Issues (263 events/week, SOMIC-PROD-18).
 * This bounded counter makes them an operational signal instead of a product
 * failure, while fixed buckets keep metric cardinality bounded.
 */
import * as Sentry from "@sentry/react";

export const VIDEO_SSE_RECONNECT_METRIC = "video_sse.reconnect_attempt";

export type ReconnectAttemptBucket = "1" | "2-3" | "4+";
export type ReconnectBackoffBucket = "3s" | "6-12s" | "24-30s";

export function reconnectAttemptBucket(attempt: number): ReconnectAttemptBucket {
  if (attempt <= 1) return "1";
  if (attempt <= 3) return "2-3";
  return "4+";
}

export function reconnectBackoffBucket(backoffMs: number): ReconnectBackoffBucket {
  if (backoffMs <= 3_000) return "3s";
  if (backoffMs <= 12_000) return "6-12s";
  return "24-30s";
}

/**
 * Hard privacy boundary: emit only attempt_bucket, backoff_bucket, and
 * visibility_state. Never add a project id, user id, URL, raw error text, or
 * EventSource payload.
 */
export function recordVideoSseReconnectAttempt({
  attempt,
  backoffMs,
  visibilityState,
}: {
  attempt: number;
  backoffMs: number;
  visibilityState: string;
}): void {
  try {
    Sentry.metrics.count(VIDEO_SSE_RECONNECT_METRIC, 1, {
      attributes: {
        attempt_bucket: reconnectAttemptBucket(attempt),
        backoff_bucket: reconnectBackoffBucket(backoffMs),
        visibility_state: visibilityState,
      },
    });
  } catch {
    // Observability must never break the stream.
  }
}
