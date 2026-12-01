export type JobPriority = "urgent" | "normal" | "low";

export type QueueDeferralReason = "personal_codex_account_in_use";

export interface QueueDeferral {
  reason: QueueDeferralReason;
  first_deferred_at: Date;
  not_before: Date;
  count: number;
  /** Active two-phase handoff. Startup recovery commits this before dequeue. */
  prepared: boolean;
}

export interface QueueJob {
  id: string;
  run_id: string;
  session_key: string;
  priority: JobPriority;
  payload: Record<string, unknown>;
  created_at: Date;
  /** Completed deliveries that ended in nack. 0 on first delivery. */
  attempts?: number;
  /** Durable bounded-wait state. Omitted for immediate task-drain deferrals. */
  deferral?: QueueDeferral;
}

export interface ClaimedQueueJob extends QueueJob {
  /** Identifies this dequeue claim so ambiguous settlement retries cannot affect a later claim. */
  claim_token: string;
}

export interface QueueConfig {
  global_max_active: number;
  poll_interval_ms: number;
}

export interface QueueStats {
  depth: number;
  active_count: number;
  p95_latency_ms: number;
  lanes: Record<string, QueueLaneStats>;
}

export interface QueueLaneStats {
  depth: number;
  active: number;
  p95_wait_ms: number;
}
