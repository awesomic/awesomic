/**
 * Shared positional WHERE-clause builder for `usage_records` analytics queries.
 *
 * Extracted from usage-store.ts so per-user / daily-model breakdown modules can
 * reuse the exact same window semantics without a third inline copy (AGENTS.md
 * §14) and without importing usage-store.ts (which imports them back — circular).
 *
 * `paramOffset` is the count of positional params already bound before this
 * clause. A query that binds `$1` to a user id passes `paramOffset = 1`, so the
 * window predicates start at `$2`.
 */

export interface UsageWindowFilters {
  from?: string;
  to?: string;
  teamId?: string;
  userId?: string;
}

export function buildWhereClause(
  filters: UsageWindowFilters,
  paramOffset: number,
): { clause: string; params: unknown[] } {
  const conditions: string[] = [];
  const params: unknown[] = [];

  if (filters.from) {
    conditions.push(`ur.recorded_at >= $${paramOffset + params.length + 1}`);
    params.push(filters.from);
  }
  if (filters.to) {
    conditions.push(`ur.recorded_at < ($${paramOffset + params.length + 1}::date + interval '1 day')`);
    params.push(filters.to);
  }
  if (filters.teamId) {
    conditions.push(`ur.team_id = $${paramOffset + params.length + 1}`);
    params.push(filters.teamId);
  }
  if (filters.userId) {
    conditions.push(`ur.user_id = $${paramOffset + params.length + 1}`);
    params.push(filters.userId);
  }

  const clause = conditions.length > 0 ? `WHERE ${conditions.join(" AND ")}` : "";
  return { clause, params };
}
