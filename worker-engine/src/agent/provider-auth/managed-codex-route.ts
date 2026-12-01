// Not in the open-source edition. Private source: same path.
//
// The company-funded managed Codex route is an Awesomic Cloud feature. In this edition every turn
// runs on the standard route: nothing can select another one, so the stub keeps only the standard
// branch of each call (the turn's root author is still the actor, as in the full edition).
import type { PgPool } from "@/db/pool.ts";
import { loadPersistedRootAuthor } from "./selection.ts";

export const CODEX_ROUTES = ["standard"] as const;
export type CodexRoute = (typeof CODEX_ROUTES)[number];

export const MANAGED_CODEX_ROUTE_ID = "managed_codex";

export const CODEX_ROUTE_ADMIN_ONLY_MESSAGE = "Only a platform admin can set a group's Codex route";

/** Every group is on the standard route here, whatever an earlier version stored. */
export function codexRouteOnWire(_stored: string): string {
  return "standard";
}

export function isManagedCodexRoute(_route: unknown): boolean {
  return false;
}

export interface ManagedCodexRouteSnapshot {
  route: CodexRoute;
  messageId: string;
  actorUserId: string | null;
}

/** `null` when the user no longer exists, as in the full edition. */
export async function loadUserCodexRoute(
  pool: PgPool,
  actorUserId: string,
  teamId: string | null,
): Promise<CodexRoute | null> {
  // The full edition's read, so the same rows decide whether the user still exists.
  const user = await pool.query(
    `SELECT u.codex_route,
            (SELECT g.codex_route
               FROM memberships m
               JOIN team_groups g ON g.id = m.group_id AND g.team_id = m.team_id
              WHERE m.user_id = u.id AND m.team_id = $2::uuid) AS group_codex_route
       FROM users u
      WHERE u.id = $1`,
    [actorUserId, teamId],
  );
  return user.rows.length === 0 ? null : "standard";
}

export function assertManagedCodexRuntime(_input: {
  managedCodexRoute: boolean;
  provider: string;
  runtimeBackendKind: string;
  model: string;
}): void {}

export async function resolveManagedCodexRoute(
  pool: PgPool,
  input: { sessionId: string; taskId: string; messageId: string; provider: string },
): Promise<{ snapshot: ManagedCodexRouteSnapshot; resetProviderContinuity: boolean }> {
  const session = await pool.query(
    "SELECT provider_options, provider_session_id FROM agent_sessions WHERE id = $1 AND task_id = $2",
    [input.sessionId, input.taskId],
  );
  if (!session.rows[0]) throw new Error("Managed Codex route session is unavailable");
  const actor = await loadPersistedRootAuthor(pool, input);
  // A deleted author runs like an actorless turn instead of crashing it.
  const route = actor ? await loadUserCodexRoute(pool, actor.userId, null) : null;
  return {
    snapshot: { route: "standard", messageId: input.messageId, actorUserId: actor && route ? actor.userId : null },
    resetProviderContinuity: false,
  };
}
