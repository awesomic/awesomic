import { type AuthContext, createAuthMiddleware } from "@/api/middleware/auth.ts";
import { withErrorHandler } from "@/api/middleware/error-handler.ts";
import { jsonResponse, readJsonBody } from "@/api/utils.ts";
import { refuseCanary } from "@/auth/canary.ts";
import { type ConnectScope, isConnectScope } from "@/connect/principal.ts";
import { createPersonalKey, listPersonalKeys, revokeGrant } from "@/connect/store.ts";
import type { PgPool } from "@/db/pool.ts";
import { IMPERSONATION_REFUSAL } from "@/marketplace/human-task-request.ts";
import { ForbiddenError, NotFoundError, ValidationError } from "@/shared/errors.ts";

const CREATE_FIELDS = new Set(["label", "scopes"]);

export function parsePersonalKeyInput(raw: unknown): { label: string; scopes: ConnectScope[] } {
  if (!raw || typeof raw !== "object" || Array.isArray(raw))
    throw new ValidationError("request body must be an object");
  const value = raw as Record<string, unknown>;
  if (Object.keys(value).some((key) => !CREATE_FIELDS.has(key)))
    throw new ValidationError("request body contains unsupported fields");
  if (typeof value.label !== "string" || !value.label.trim() || value.label.trim().length > 80) {
    throw new ValidationError("label must be a non-empty string of at most 80 characters");
  }
  if (!Array.isArray(value.scopes) || value.scopes.some((scope) => !isConnectScope(scope))) {
    throw new ValidationError("scopes must contain only read or chat");
  }
  const scopes = [...new Set(value.scopes)] as ConnectScope[];
  if (!scopes.includes("read")) throw new ValidationError("scopes must be read or read and chat");
  return { label: value.label.trim(), scopes: scopes.includes("chat") ? ["read", "chat"] : ["read"] };
}

function refuseImpersonation(ctx: AuthContext): void {
  if (ctx.impersonatedByUserId) throw new ForbiddenError(IMPERSONATION_REFUSAL);
}

export function createConnectKeyRoutes(pool: PgPool, resource: () => string) {
  const handlers = {
    async list(_req: Request, ctx: AuthContext): Promise<Response> {
      return jsonResponse({ keys: await listPersonalKeys(pool, ctx.userId) });
    },
    async create(req: Request, ctx: AuthContext): Promise<Response> {
      refuseImpersonation(ctx);
      refuseCanary(ctx, "api_keys");
      const input = parsePersonalKeyInput(await readJsonBody<unknown>(req, { maxBytes: 1024 }));
      const created = await createPersonalKey(pool, { userId: ctx.userId, resource: resource(), ...input });
      return jsonResponse({ key: created.key, token: created.token }, 201, { "Cache-Control": "no-store" });
    },
    async revoke(req: Request, ctx: AuthContext): Promise<Response> {
      refuseImpersonation(ctx);
      const id = new URL(req.url).pathname.split("/").at(-1) ?? "";
      if (!(await revokeGrant(pool, ctx.userId, id, "personal_key"))) throw new NotFoundError("Connect key", id);
      return new Response(null, { status: 204 });
    },
  };
  const { withAuth } = createAuthMiddleware(pool);
  return {
    list: withErrorHandler(withAuth(handlers.list)),
    create: withErrorHandler(withAuth(handlers.create)),
    revoke: withErrorHandler(withAuth(handlers.revoke)),
  };
}
