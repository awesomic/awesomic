import type { AuthContext } from "../middleware/auth.ts";

/**
 * Stamp the CURRENT caller onto a run payload so downstream consumers
 * (step-supervisor `resolveTaskProjectId`, real-step-executor MCP env
 * gating, mcp-project-files / mcp-figma boot-time authorization) honor
 * the acting user instead of falling back to `tasks.created_by`.
 *
 * Skipping this stamp on revision / retry / regenerate routes is the
 * root cause of "figma MCP stripped (missing run scope) has_actor:false"
 * — agents get the `<project_catalog>` block with `link[figma]` entries
 * in the system prompt but no `figma_*` tools to actually fetch them.
 *
 * Same fix also closes the per-call security regression Codex /review
 * round-10 (2026-04-23) flagged for agent-start: a removed collaborator
 * could re-trigger a run on an old task and silently pull private
 * project context via the historical creator's identity.
 */
export function stampActorOnPayload(
  payload: Record<string, unknown> | undefined,
  ctx: Pick<AuthContext, "userId" | "userRole" | "teamRole">,
): Record<string, unknown> {
  const stamp = {
    _actor_user_id: ctx.userId,
    _actor_user_role: ctx.userRole,
    _actor_team_role: ctx.teamRole,
  };
  return payload ? { ...payload, ...stamp } : { ...stamp };
}
