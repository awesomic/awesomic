import type { AuthContext } from "@/api/middleware/auth.ts";
import { jsonResponse, readJsonBody } from "@/api/utils.ts";
import type { PgPool } from "@/db/pool.ts";
import { MAX_ITEM_BYTES, MEMORY_CATEGORIES, type MemoryCategory } from "@/memory/memory-parser.ts";
import { createMemoryRefreshService } from "@/memory/memory-refresh-service.ts";
import {
  createMemoryService,
  MEMORY_LIMIT_BYTES,
  MEMORY_LIMIT_TOKENS,
  MemoryRevisionError,
} from "@/memory/memory-service.ts";

const MEMORY_DOMAIN_ERRORS = new Set([
  "memory_item_too_large",
  "memory_content_must_be_text",
  "memory_content_empty",
  "memory_category_invalid",
  "memory_patch_empty",
  "memory_revision_conflict",
  "memory_revision_required",
  "memory_refresh_settings_patch_empty",
  "memory_refresh_timezone_invalid",
  "memory_refresh_window_invalid",
]);

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function errorResponse(error: unknown, field: "text" | "content" | "request" = "request"): Response {
  const code = error instanceof Error ? error.message : "invalid_memory_request";
  if (code === "memory_not_found") return jsonResponse({ code }, 404);
  if (code === "memory_duplicate") return jsonResponse({ code }, 409);
  if (error instanceof MemoryRevisionError) {
    return jsonResponse(
      { code, current_revision: error.current_revision },
      code === "memory_revision_required" ? 428 : 412,
      { ETag: `"${error.current_revision}"` },
    );
  }
  if (code === "memory_budget_exceeded")
    return jsonResponse(
      {
        code,
        rendered_limit_bytes: MEMORY_LIMIT_BYTES,
        admission_limit_tokens: MEMORY_LIMIT_TOKENS,
        attempted_bytes: (error as { attempted_bytes?: number }).attempted_bytes,
        attempted_tokens: (error as { attempted_tokens?: number }).attempted_tokens,
      },
      409,
    );
  if (MEMORY_DOMAIN_ERRORS.has(code)) return jsonResponse({ code: "invalid_memory_request", field, reason: code }, 400);
  throw error;
}
export function createMemoryHandlers(pool: PgPool) {
  const service = createMemoryService(pool);
  const refresh = createMemoryRefreshService(pool);
  return {
    list: (_req: Request, ctx: AuthContext) =>
      service.list(ctx.userId).then((body) => jsonResponse(body, 200, { ETag: `"${body.revision}"` })),
    create: async (req: Request, ctx: AuthContext) => {
      try {
        const body: unknown = await readJsonBody(req, { maxBytes: MAX_ITEM_BYTES + 1024 });
        if (!isRecord(body) || Object.keys(body).some((key) => key !== "category" && key !== "content"))
          throw new Error("memory_patch_empty");
        if (typeof body.category !== "string" || !MEMORY_CATEGORIES.includes(body.category as MemoryCategory))
          throw new Error("memory_category_invalid");
        if (typeof body.content !== "string") throw new Error("memory_content_must_be_text");
        const result = await service.saveManual(ctx.userId, body.category as MemoryCategory, body.content);
        if (result.duplicate) throw new Error("memory_duplicate");
        return jsonResponse(result, 201, { ETag: `"${result.revision}"` });
      } catch (error) {
        return errorResponse(error, "content");
      }
    },
    update: async (req: Request, ctx: AuthContext, id: string) => {
      try {
        if (!/^[0-9a-f-]{36}$/i.test(id)) throw new Error("memory_not_found");
        const body: unknown = await readJsonBody(req, { maxBytes: MAX_ITEM_BYTES + 1024 });
        if (
          !isRecord(body) ||
          !Object.keys(body).length ||
          Object.keys(body).some((key) => key !== "category" && key !== "content")
        )
          throw new Error("memory_patch_empty");
        if (
          body.category !== undefined &&
          (typeof body.category !== "string" || !MEMORY_CATEGORIES.includes(body.category as MemoryCategory))
        )
          throw new Error("memory_category_invalid");
        if (body.content !== undefined && typeof body.content !== "string")
          throw new Error("memory_content_must_be_text");
        const category = body.category as MemoryCategory | undefined;
        const expected = parseIfMatch(req.headers.get("if-match"));
        const result = await service.update(ctx.userId, id, category, body.content as string | undefined, expected);
        return jsonResponse(result, 200, { ETag: `"${result.revision}"` });
      } catch (error) {
        return errorResponse(error, "content");
      }
    },
    remove: async (req: Request, ctx: AuthContext, id: string) => {
      try {
        const result = await service.remove(ctx.userId, id, parseIfMatch(req.headers.get("if-match")));
        return new Response(null, { status: 204, headers: { ETag: `"${result.revision}"` } });
      } catch (e) {
        return errorResponse(e);
      }
    },
    getRefreshSettings: async (_req: Request, ctx: AuthContext) => jsonResponse(await refresh.getSettings(ctx.userId)),
    updateRefreshSettings: async (req: Request, ctx: AuthContext) => {
      try {
        const body: unknown = await readJsonBody(req, { maxBytes: 1024 });
        if (
          !isRecord(body) ||
          !Object.keys(body).length ||
          Object.keys(body).some((key) => !["enabled", "timezone", "window_start_minute"].includes(key)) ||
          (body.enabled !== undefined && typeof body.enabled !== "boolean") ||
          (body.timezone !== undefined && typeof body.timezone !== "string") ||
          (body.window_start_minute !== undefined && typeof body.window_start_minute !== "number")
        ) {
          throw new Error("memory_refresh_settings_patch_empty");
        }
        return jsonResponse(
          await refresh.updateSettings(ctx.userId, {
            ...(body.enabled === undefined ? {} : { enabled: body.enabled }),
            ...(body.timezone === undefined ? {} : { timezone: body.timezone }),
            ...(body.window_start_minute === undefined ? {} : { window_start_minute: body.window_start_minute }),
          }),
        );
      } catch (error) {
        return errorResponse(error);
      }
    },
  };
}

function parseIfMatch(value: string | null): number | undefined {
  if (value === null) return undefined;
  const match = value.trim().match(/^"?(\d+)"?$/);
  if (!match) throw new Error("memory_revision_conflict");
  return Number(match[1]);
}
