import type { AuthContext } from "@/api/middleware/auth.ts";
import { requireTaskOwnerOrAdmin } from "@/api/middleware/require-owner.ts";
import { requireProjectEditorOrAdmin, requireTeamAdmin } from "@/api/routes/mcp-installation-ops.ts";
import type { PgPool } from "@/db/pool.ts";
import { isValidUUID, ValidationError } from "@/shared/index.ts";

export type SkillScope =
  | { scopeType: "team"; scopeId: null }
  | { scopeType: "user"; scopeId: string }
  | { scopeType: "task" | "project"; scopeId: string };

export function parseSkillBindingBody(body: unknown, userId: string): SkillScope {
  if (!body || typeof body !== "object") throw new ValidationError("body must be a JSON object");
  const raw = body as Record<string, unknown>;
  const rawScopeType = raw.scope_type ?? raw.scopeType;
  const scopeId = raw.scope_id ?? raw.scopeId ?? raw.task_id ?? raw.taskId ?? raw.project_id ?? raw.projectId;
  const scopeType = rawScopeType === undefined && (raw.task_id || raw.taskId) ? "task" : rawScopeType;
  return validateSkillScope(scopeType, scopeId, userId);
}

export function parseSkillBindingScope(url: URL, userId: string): SkillScope {
  return validateSkillScope(url.searchParams.get("scope_type"), url.searchParams.get("scope_id"), userId);
}

export async function requireSkillScopeWrite(pool: PgPool, scope: SkillScope, ctx: AuthContext): Promise<void> {
  switch (scope.scopeType) {
    case "team":
      requireTeamAdmin(ctx);
      return;
    case "project":
      await requireProjectEditorOrAdmin(pool, scope.scopeId, ctx);
      return;
    case "task":
      await requireTaskOwnerOrAdmin(pool, scope.scopeId, ctx);
      return;
    case "user":
      if (scope.scopeId !== ctx.userId) {
        throw new ValidationError("user scope can only target the signed-in user", { scope_id: "must match user" });
      }
  }
}

function validateSkillScope(rawScopeType: unknown, rawScopeId: unknown, userId: string): SkillScope {
  if (rawScopeType === "team") return { scopeType: "team", scopeId: null };
  if (rawScopeType === "user") {
    const scopeId = rawScopeId ?? userId;
    if (scopeId !== userId) {
      throw new ValidationError("user scope can only target the signed-in user", { scope_id: "must match user" });
    }
    return { scopeType: "user", scopeId: userId };
  }
  if (rawScopeType !== "task" && rawScopeType !== "project") {
    throw new ValidationError("scope_type must be user, team, task, or project", {
      scope_type: "must be user, team, task, or project",
    });
  }
  if (typeof rawScopeId !== "string" || !isValidUUID(rawScopeId)) {
    throw new ValidationError("scope id must be a valid UUID", { scope_id: "must be a valid UUID" });
  }
  return { scopeType: rawScopeType, scopeId: rawScopeId };
}
