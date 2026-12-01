// worker-engine/src/sandbox/metrics.ts
//
// Process-lifetime operational counters for the sandbox runtime. The worker has
// no push-metrics pipeline, so health is surfaced two ways:
//   1. Monotonic counters exposed via GET /metrics (`sandbox` block) — an
//      operator can poll acquire/teardown/broker health without grepping logs,
//      and diff over time for rates.
//   2. Every FAILURE also emits an attributable structured log line (stable
//      `event` name + task_id / sandbox) so log-based alerting can fire on it.
//
// Previously these were `console.log` latency lines only, with no failure
// counter, no task attribution, and nothing surfaced through /metrics — a Vercel
// degradation was invisible until users complained.

import type { SandboxLifecycleReason } from "@/agent/model-capabilities/types.ts";
import { createLogger } from "@/shared/logger.ts";

const log = createLogger("sandbox-metrics");

/**
 * The acquire-failure event name, bound to the shared runtime lifecycle
 * vocabulary instead of respelled here.
 *
 * It used to be a bare literal typed by nothing, so `SANDBOX_LIFECYCLE_REASONS`
 * and the string an operator actually greps for could drift apart silently —
 * rename the member and this line would keep emitting the old word. `satisfies`
 * makes that a compile error.
 */
const ACQUIRE_FAILURE_EVENT = "sandbox_acquire_failure" satisfies SandboxLifecycleReason;

export interface SandboxMetricsSnapshot {
  cold_start_count: number;
  cold_start_total_ms: number;
  run_count: number;
  run_total_ms: number;
  acquire_failure_count: number;
  teardown_failure_count: number;
  broker_5xx_count: number;
}

const counters: SandboxMetricsSnapshot = {
  cold_start_count: 0,
  cold_start_total_ms: 0,
  run_count: 0,
  run_total_ms: 0,
  acquire_failure_count: 0,
  teardown_failure_count: 0,
  broker_5xx_count: 0,
};

export function recordColdStart(ms: number): void {
  counters.cold_start_count++;
  counters.cold_start_total_ms += ms;
}

export function recordRunTotal(ms: number): void {
  counters.run_count++;
  counters.run_total_ms += ms;
}

/** A sandbox acquire ultimately failed (after retries / circuit-open). */
export function recordAcquireFailure(ctx: { taskId: string; error: string }): void {
  counters.acquire_failure_count++;
  log.error("sandbox acquire failed", {
    event: ACQUIRE_FAILURE_EVENT,
    task_id: ctx.taskId,
    error: ctx.error,
  });
}

/** A sandbox stop/release failed after a turn (the VM may linger until reaped). */
export function recordTeardownFailure(ctx: { taskId: string; error: string }): void {
  counters.teardown_failure_count++;
  log.warn("sandbox teardown failed", {
    event: "sandbox_teardown_failure",
    task_id: ctx.taskId,
    error: ctx.error,
  });
}

/** A host broker RPC returned an internal 5xx (browse / templates RAG). */
export function recordBroker5xx(ctx: { route: string; sandbox: string; status: number }): void {
  counters.broker_5xx_count++;
  log.warn("sandbox broker 5xx", {
    event: "sandbox_broker_5xx",
    route: ctx.route,
    sandbox: ctx.sandbox,
    status: ctx.status,
  });
}

/** Snapshot the counters for the GET /metrics response. */
export function getSandboxMetrics(): SandboxMetricsSnapshot {
  return { ...counters };
}

/** Test-only: reset every counter to zero between cases. */
export function resetSandboxMetricsForTest(): void {
  for (const key of Object.keys(counters) as (keyof SandboxMetricsSnapshot)[]) {
    counters[key] = 0;
  }
}
