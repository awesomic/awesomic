/**
 * Pure lifecycle-transition rules for runtime servers (RFC Billing › Lifecycle
 * actions). One source of truth for which user action is valid from which status
 * and the status it resolves to — so the routes, the store guards, and the
 * provisioning/teardown workers never disagree (AGENTS.md § Non-negotiable implementation rules).
 *
 * The hard invariants this encodes:
 *  - `start` is valid ONLY from `paused` (recovery from suspension is driven by
 *    `invoice.payment_succeeded`, never a user start).
 *  - `stop`/`reboot` are valid only from `active`/`rebooting`/`paused`
 *    and are REJECTED on `payment_past_due`/`suspended`/`abuse_suspended` and the
 *    terminal states, so they can never re-power a Droplet suspension cut off.
 *  - `reboot` resolves to `rebooting`, NEVER `provisioning` (a known
 *    PR #734 trap).
 *  - dunning recovery (`payment_succeeded` → `active`) is allowed only from
 *    `payment_past_due`/`suspended`, never from `abuse_suspended`/`deleting`/
 *    `deleted` (abuse recovery is operator-only; a destroyed row is terminal).
 */

import type { RuntimeServerAction, RuntimeServerStatus } from "./runtime-wire.ts";

/** Source statuses from which stop/reboot may run. */
export const RUNTIME_RUNNING_SOURCE_STATUSES: readonly RuntimeServerStatus[] = ["active", "rebooting", "paused"];

/** Statuses a non-payment `payment_succeeded` may recover to `active` from. */
export const RUNTIME_RECOVERY_SOURCE_STATUSES: readonly RuntimeServerStatus[] = ["payment_past_due", "suspended"];

/**
 * Statuses where a paid invoice truly funds NO live/recoverable server, so a
 * `payment_succeeded` there is an orphaned charge that needs a manual void/refund
 * (RFC Billing). Recovery is impossible (abuse recovery is operator-only, a
 * failed provision has no Droplet, a terminal row is gone). Distinct from the
 * healthy pre-active/running statuses, where the first subscription payment is
 * routine and must NOT raise a manual-intervention alarm.
 */
export const RUNTIME_ORPHANED_CHARGE_STATUSES: readonly RuntimeServerStatus[] = [
  "abuse_suspended",
  "provision_failed",
  "deleting",
  "deleted",
];

export type LifecycleActionOutcome =
  | { ok: true; nextStatus: RuntimeServerStatus; fromStatuses: readonly RuntimeServerStatus[] }
  | { ok: false; reason: string };

/**
 * Resolve a user lifecycle action against the current status. Returns the target
 * status + the set of source statuses the guarded compare-and-set should allow,
 * or a typed rejection reason for an invalid action from this status.
 */
export function resolveLifecycleAction(action: RuntimeServerAction, from: RuntimeServerStatus): LifecycleActionOutcome {
  switch (action) {
    case "start":
      return from === "paused"
        ? { ok: true, nextStatus: "active", fromStatuses: ["paused"] }
        : { ok: false, reason: `start_invalid_from_${from}` };
    case "stop":
      return RUNTIME_RUNNING_SOURCE_STATUSES.includes(from)
        ? { ok: true, nextStatus: "paused", fromStatuses: RUNTIME_RUNNING_SOURCE_STATUSES }
        : { ok: false, reason: `stop_invalid_from_${from}` };
    case "reboot":
      return RUNTIME_RUNNING_SOURCE_STATUSES.includes(from)
        ? { ok: true, nextStatus: "rebooting", fromStatuses: RUNTIME_RUNNING_SOURCE_STATUSES }
        : { ok: false, reason: `reboot_invalid_from_${from}` };
    case "delete":
      return from === "deleting" || from === "deleted"
        ? { ok: false, reason: `delete_invalid_from_${from}` }
        : {
            ok: true,
            nextStatus: "deleting",
            fromStatuses: [
              "quoted",
              "checkout_pending",
              "paid_awaiting_provision",
              "provisioning",
              "bootstrapping",
              "active",
              "rebooting",
              "paused",
              "payment_past_due",
              "suspended",
              "abuse_suspended",
              "provision_failed",
            ],
          };
    default:
      return { ok: false, reason: "unknown_action" };
  }
}

/** Whether `invoice.payment_succeeded` may recover this server to `active`. */
export function isRecoveryAllowed(from: RuntimeServerStatus): boolean {
  return RUNTIME_RECOVERY_SOURCE_STATUSES.includes(from);
}

/**
 * Whether a `payment_succeeded` on this (non-recoverable) status is an orphaned
 * charge funding no live server — the only non-recoverable case that warrants a
 * manual void/refund alarm. Healthy pre-active/running statuses are routine.
 */
export function isOrphanedCharge(from: RuntimeServerStatus): boolean {
  return RUNTIME_ORPHANED_CHARGE_STATUSES.includes(from);
}
