/**
 * The one producer of Studio's runtime lifecycle facts.
 *
 * `model-capabilities/types.ts` declared `SANDBOX_LIFECYCLE_REASONS` so that a
 * runtime failure could never be read as a statement about model equivalence —
 * the exact misreading behind the August Fable High incident, where a Cursor
 * turn failed three times during Vercel Sandbox acquisition BEFORE Cursor was
 * ever invoked. The vocabulary shipped; the emitters did not. Every reason had
 * zero production writers, so after an incident nobody could answer the four
 * questions the issue asks for as separable facts:
 *
 *   1. was the route accepted?            -> `route_accepted`
 *   2. did the runtime come up?           -> `runtime_acquired`, or one of the
 *                                            three ways acquisition can end
 *                                            without a usable runtime
 *   3. did the provider get a request?    -> `provider_execution_started`
 *   4. did cleanup settle?                -> `sandbox_cleanup_settled`
 *
 * ## Why a structured log line, and not an envelope or a column
 *
 * These are operator facts, read after an incident, not product state:
 *
 * - An agent-session `lifecycle` envelope is a durable transcript row the user
 *   sees, with a closed status vocabulary (`running` / `queued` / `idle` / …).
 *   Four more statuses would either break that contract or put four system rows
 *   into every chat.
 * - A durable column needs a migration and a read path for a fact whose only
 *   consumer is an incident responder.
 * - `sandbox/metrics.ts` already states the house rule for exactly this class of
 *   fact: the worker has no push-metrics pipeline, so "every FAILURE also emits
 *   an attributable structured log line (stable `event` name + task_id /
 *   sandbox) so log-based alerting can fire on it".
 *
 * What actually failed in the incident was not the medium. It was that the
 * facts did not exist, and that the nearest stand-ins could not be joined to
 * anything: `log.info("sandbox acquired")` fires after the workspace seed and
 * carries no session or route, and the `lifecycle: running` envelope is pushed
 * before the CLI starts on the personal-auth path. So every line here carries
 * the full join key set — session, task, turn, route — and is emitted at the
 * moment the fact becomes true.
 *
 * ## Why the reasons are not spelled here
 *
 * `event` is typed `SandboxLifecycleReason`, and `SANDBOX_LIFECYCLE_LOG_LEVEL`
 * is an exhaustive `Record` over it. Adding a reason to the shared const is a
 * type error here until it is given a level, and
 * `__tests__/sandbox-lifecycle-emitter-contract.test.ts` fails until it is also
 * given a real production emitter. That pair is what keeps the vocabulary and
 * the emitters from drifting apart again.
 *
 * The one decision with branches — how a turn's acquisition window ended — is
 * `runtimeAcquisitionOutcome` below: a pure function, so the callers stay a
 * single `recordSandboxLifecycle` line and the rule itself is testable without
 * standing up a worker turn.
 */

import type { RuntimeKind, SandboxLifecycleReason } from "@/agent/model-capabilities/types.ts";
import { createLogger, type LogLevel } from "@/shared/logger.ts";
import type { AgentProviderId } from "@/shared/types/events.ts";

const log = createLogger("runtime-lifecycle");

/**
 * The severity each fact is written at.
 *
 * Exhaustive on purpose: a new member of `SANDBOX_LIFECYCLE_REASONS` does not
 * compile until someone decides whether it is routine or an operator alarm.
 * Cancellation is routine — a user pressed stop — so it is `info`; only the two
 * outcomes that leave a turn without a runtime it can prove are `error`.
 */
export const SANDBOX_LIFECYCLE_LOG_LEVEL: Readonly<Record<SandboxLifecycleReason, LogLevel>> = Object.freeze({
  route_accepted: "info",
  runtime_acquired: "info",
  provider_execution_started: "info",
  sandbox_acquire_failure: "error",
  sandbox_acquire_indeterminate: "error",
  sandbox_cancelled: "info",
  sandbox_cleanup_settled: "info",
  sandbox_cleanup_unsettled: "error",
});

/**
 * The identity a lifecycle fact is joined on.
 *
 * `sessionId` / `turnId` are nullable because the schedule-fire gate genuinely
 * runs before either exists — the schedule's task and session are created after
 * its stored decision is admitted. `routeId` is present only when the turn
 * carries a persisted `RouteDecisionV1`, which today means a scheduled fire;
 * a chat turn's route is identified by the provider/model pair on the same line
 * (`resolveRoute` is called only by the scheduling service).
 */
export interface SandboxLifecycleTurn {
  /** `agent_sessions.id`. */
  sessionId: string | null;
  /** `tasks.id`. */
  taskId: string | null;
  /** The user message this turn answers (`agent_messages.id`). */
  turnId: string | null;
  /** `RouteDecisionV1.routeId`, when the turn replays a persisted decision. */
  routeId: string | null;
  /** The provider that will execute, as recorded on the turn. */
  provider: AgentProviderId | null;
  /** The effective model token, once the turn has settled on one. */
  model: string | null;
  /** The contract runtime class this turn actually got. */
  runtime: RuntimeKind | null;
  /** The concrete backend behind that class (`host` / `vercel` / `digitalocean`). */
  runtimeBackend: string | null;
}

/** Extra, fact-specific context. Values stay scalar so the line stays greppable. */
export type SandboxLifecycleDetail = Record<string, string | number | boolean | null>;

/**
 * Write one lifecycle fact.
 *
 * The `event` field is the reason itself, so `event=provider_execution_started`
 * is a complete alerting predicate and the log vocabulary cannot drift from the
 * routing contract's.
 */
export function recordSandboxLifecycle(
  reason: SandboxLifecycleReason,
  turn: SandboxLifecycleTurn,
  detail: SandboxLifecycleDetail = {},
): void {
  log[SANDBOX_LIFECYCLE_LOG_LEVEL[reason]](reason, {
    event: reason,
    session_id: turn.sessionId,
    task_id: turn.taskId,
    turn_id: turn.turnId,
    route_id: turn.routeId,
    provider: turn.provider,
    model: turn.model,
    runtime: turn.runtime,
    runtime_backend: turn.runtimeBackend,
    ...detail,
  });
}

/** How a turn's runtime acquisition window can end. */
export type RuntimeAcquisitionReason = Extract<
  SandboxLifecycleReason,
  "runtime_acquired" | "sandbox_cancelled" | "sandbox_acquire_indeterminate" | "sandbox_acquire_failure"
>;

/** What the caller knows about a throw inside the acquisition window. */
export interface RuntimeAcquisitionFailure {
  /** The turn's own abort signal fired — a user, budget, or account interrupt. */
  turnCancelled: boolean;
  /** Studio proved no sandbox outlives the failed attempt. */
  ownershipSettled: boolean;
}

/**
 * Name how a turn's acquisition window ended, in the shared vocabulary.
 *
 * Two rules, both of which the code got wrong before this contract existed:
 *
 * 1. A live handle is `runtime_acquired` even when the window ends in a throw.
 *    The window also covers post-handle setup — usage-context registration, the
 *    timeout heartbeat, the `sandbox_name` write — and a failure there is not an
 *    acquisition failure: the runtime did come up. A host turn has no sandbox to
 *    acquire and is `runtime_acquired` too; the runtime it got is the host.
 * 2. `acquireChatSandbox` collapses the three empty-handed outcomes into one
 *    `recordAcquireFailure` call, which is how three declared words ended up
 *    describing one logged event. They are not the same operational fact: a
 *    cancelled turn is nobody's incident; an attempt that could not prove no
 *    microVM survives it is a paid resource Studio has lost the handle to; a
 *    clean failure is the provider saying no.
 *
 * Cancellation outranks indeterminacy deliberately. An abort is always reported
 * as indeterminate by `acquireWithCancellation` (that is what
 * `SandboxAcquireIndeterminateError` means), so the other order would make
 * `sandbox_cancelled` unreachable and page an operator for a user pressing stop.
 * The unproven ownership is not lost: it rides along as `ownership_settled` on
 * the emitted line.
 */
export function runtimeAcquisitionOutcome(input: {
  /** A sandbox handle is live for this turn. */
  sandboxAcquired: boolean;
  /** `null` when the window closed normally. */
  failure: RuntimeAcquisitionFailure | null;
}): RuntimeAcquisitionReason {
  if (!input.failure || input.sandboxAcquired) return "runtime_acquired";
  if (input.failure.turnCancelled) return "sandbox_cancelled";
  return input.failure.ownershipSettled ? "sandbox_acquire_failure" : "sandbox_acquire_indeterminate";
}

/** How a turn's terminal cleanup ended. */
export type TerminalCleanupReason = Extract<
  SandboxLifecycleReason,
  "sandbox_cleanup_settled" | "sandbox_cleanup_unsettled"
>;

/**
 * Name how terminal cleanup ended.
 *
 * The worker's `finally` deliberately swallows several cleanup failures —
 * sandbox release, broker-token revocation, Cursor credential teardown,
 * warm-lease finish and quarantine — so that one failed step cannot mask the
 * turn's real error. That makes an unconditional "settled" a lie on exactly the
 * paths an operator cares about: a sandbox or a revocable credential may still
 * be live. Silence at least did not claim otherwise, so the positive fact has to
 * be earned. Every swallow site records a stable label, and a non-empty list is
 * a different word.
 */
export function terminalCleanupOutcome(failures: readonly string[]): TerminalCleanupReason {
  return failures.length === 0 ? "sandbox_cleanup_settled" : "sandbox_cleanup_unsettled";
}
