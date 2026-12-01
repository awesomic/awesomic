/** Trusted legacy task alias t, shared by atomic creation and rollout backfill. */
export const LEGACY_ASSIGNEE_KIND_SQL =
  "CASE WHEN t.assigned_to IS NOT NULL THEN 'person' WHEN t.source='human' THEN 'match' ELSE 'agent' END";
export const LEGACY_AGENT_PROVIDER_SQL =
  "CASE WHEN t.assigned_to IS NULL AND t.source<>'human' THEN COALESCE(t.agent_provider,'claude') END";

/** Work-item assignees that are people (a teammate, a chosen talent, or a talent match pending). */
export const HUMAN_ASSIGNEE_KINDS_SQL = "('person','talent','match')";

/**
 * A chat is a person's task when a person holds it: a Talent task, a teammate assignment, or a
 * work item assigned to a person. `t` is the chat, `w` its primary work item (may be NULL).
 */
export function humanAssignedTaskSql(t: string, w: string): string {
  return `(${t}.source='human' OR ${t}.assigned_to IS NOT NULL OR ${w}.assignee_kind IN ${HUMAN_ASSIGNEE_KINDS_SQL})`;
}
