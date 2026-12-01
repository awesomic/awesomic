/**
 * The one place that turns a Claude SDK task notification into a human cause.
 *
 * `SDKTaskNotificationMessage` carries `status` (one of three words) next to
 * `summary` (the child's own account of what happened). `event-mapper.ts` used
 * to keep only `status`, so every failed subagent reached the user, the admin
 * error inventory, and `agent_messages` as the bare word "errored" with no
 * cause -- which is why `admin-error-causes.ts` had to classify
 * `^Sub-agent .* errored$` as `no_error_recorded`. The cause was never missing;
 * it was computed by the provider and discarded at this boundary.
 *
 * A future provider that gains the same notification shape has one seam to reuse.
 */

/** Bound on the projected cause. The SDK does not cap `summary`, and this text
 * reaches a chat envelope and a DB row, so the boundary -- not the consumer --
 * decides the size. Long enough for a real stack line, short enough to stay a
 * one-liner in the chat transcript. */
export const MAX_SUBAGENT_FAILURE_CAUSE_LENGTH = 300;

/**
 * Collapse whitespace and bound the length, so a multi-line child summary stays
 * one transcript line. Returns null for anything that carries no information.
 */
function normalizeCause(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const collapsed = raw.replace(/\s+/g, " ").trim();
  if (collapsed.length === 0) return null;
  if (collapsed.length <= MAX_SUBAGENT_FAILURE_CAUSE_LENGTH) return collapsed;
  return `${collapsed.slice(0, MAX_SUBAGENT_FAILURE_CAUSE_LENGTH - 1)}…`;
}

/**
 * The message a failed subagent reports.
 *
 * Prefers the provider's own `summary`. Falls back to the bare status only when
 * the notification genuinely carried no summary, so the caller never has to
 * decide between the two and a missing summary stays visibly a missing summary
 * rather than becoming an invented cause.
 */
export function subagentFailureMessage(status: unknown, summary: unknown): string {
  const cause = normalizeCause(summary);
  const statusLabel = typeof status === "string" && status.length > 0 ? status : "errored";
  return cause ?? statusLabel;
}
