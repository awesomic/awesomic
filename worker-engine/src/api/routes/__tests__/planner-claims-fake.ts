/**
 * The planner's call claims (`task_planner_claims`) for the route tests' fake
 * pools. Claims live on the test's own state object, so two "workers" built on
 * one state share them as two replicas share one database.
 */

const CLAIMS = new WeakMap<object, Map<string, { claimId: string; expiresAt: number }>>();

function claimsOf(state: object): Map<string, { claimId: string; expiresAt: number }> {
  let claims = CLAIMS.get(state);
  if (!claims) {
    claims = new Map();
    CLAIMS.set(state, claims);
  }
  return claims;
}

/** The claims a test's state holds right now, by task. */
export function heldPlannerClaims(state: object): string[] {
  const now = Date.now();
  return [...claimsOf(state)].filter(([, claim]) => claim.expiresAt > now).map(([taskId]) => taskId);
}

/** Answers a claim query, or null when the SQL is not one. */
export function plannerClaimQuery(
  state: object,
  sql: string,
  params: unknown[],
): { rows: Array<Record<string, unknown>>; rowCount: number } | null {
  if (!sql.includes("task_planner_claims")) return null;
  const claims = claimsOf(state);
  const taskId = String(params[0]);
  const now = Date.now();
  const held = claims.get(taskId);
  if (sql.includes("INSERT INTO task_planner_claims")) {
    if (held && held.expiresAt > now) return { rows: [], rowCount: 0 };
    const claimId = String(params[1]);
    claims.set(taskId, { claimId, expiresAt: now + Number(params[2]) });
    return { rows: [{ claim_id: claimId }], rowCount: 1 };
  }
  if (sql.includes("DELETE FROM task_planner_claims")) {
    if (held?.claimId !== params[1]) return { rows: [], rowCount: 0 };
    claims.delete(taskId);
    return { rows: [], rowCount: 1 };
  }
  const live = held !== undefined && held.expiresAt > now;
  return { rows: live ? [{ "?column?": 1 }] : [], rowCount: live ? 1 : 0 };
}
