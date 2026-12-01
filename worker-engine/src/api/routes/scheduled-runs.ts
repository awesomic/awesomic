/**
 * HTTP API for scheduled runs (user-facing). Tenancy is by TEAM: every row is
 * scoped to ctx.teamId, and a project-bound schedule also follows its project's
 * access (scheduling/schedule-access.ts); a schedule can be team-wide.
 * Responses are raw snake_case rows — the camelCase boundary is UI-side
 * (ui/src/api/case.ts), not here. Manual validation, mirroring sibling
 * routes (no Valibot in the backend).
 *
 * Mounted in server.ts. run-now delegates the fire orchestration to an injected
 * callback so this route never imports scheduler internals.
 */

import type { AuthContext } from "@/api/middleware/auth.ts";
import { jsonResponse, readJsonBody } from "@/api/utils.ts";
import type { PgPool } from "@/db/pool.ts";
import { parseScheduleProvider } from "@/scheduling/model-config.ts";
import { validateRecurrence } from "@/scheduling/recurrence.ts";
import {
  assertCanScheduleInProject,
  filterViewableSchedules,
  loadScheduleForActor,
} from "@/scheduling/schedule-access.ts";
import type { ScheduledRunRow, SchedulingStore } from "@/scheduling/scheduling-service.ts";
import { ForbiddenError, ValidationError } from "@/shared/index.ts";

/** Orchestrates a manual fire (record execution + start turn + mark). Provided by main.ts. */
export type ScheduledRunFire = (
  schedule: ScheduledRunRow,
) => Promise<{ status: "queued" | "busy" | "duplicate"; executionId: string | null }>;

const PREFIX = "/scheduled-runs/";
const MAX_SCHEDULE_PROMPT_CHARS = 10_000;

function idFromPath(pathname: string, suffix?: string): string | null {
  if (suffix) {
    if (!pathname.startsWith(PREFIX) || !pathname.endsWith(suffix)) return null;
    const id = pathname.slice(PREFIX.length, pathname.length - suffix.length);
    return id && !id.includes("/") ? id : null;
  }
  if (!pathname.startsWith(PREFIX)) return null;
  const rest = pathname.slice(PREFIX.length);
  return rest && !rest.includes("/") ? rest : null;
}

function requireTeam(ctx: AuthContext): string {
  if (!ctx.teamId) throw new ForbiddenError("scheduled runs require a team");
  return ctx.teamId;
}

function validatedRecurrence(recurrence: unknown, timezone: string) {
  try {
    return validateRecurrence(recurrence, timezone);
  } catch (err) {
    throw new ValidationError(err instanceof Error ? err.message : "invalid recurrence", { recurrence: "invalid" });
  }
}

function optionalString(body: Record<string, unknown>, key: string): string | null | undefined {
  const raw = body[key];
  if (raw === undefined) return undefined;
  if (raw === null) return null;
  if (typeof raw === "string") return raw.trim();
  throw new ValidationError(`${key} must be a string`, { [key]: "must be a string" });
}

/**
 * Provider vocabulary is not this route's to own. It kept a literal list that
 * stopped matching the scheduling boundary the moment Cursor became a schedule
 * provider, so the same schedule was accepted or refused depending on whether
 * the caller named the provider or let it be inferred from the model id.
 */
function optionalProvider(body: Record<string, unknown>) {
  return parseScheduleProvider(body.provider);
}

export function createScheduledRunHandlers(service: SchedulingStore, pool: PgPool, fire?: ScheduledRunFire) {
  const viewable = (id: string, ctx: AuthContext) => loadScheduleForActor(service, pool, id, ctx, "view");
  const manageable = (id: string, ctx: AuthContext) => loadScheduleForActor(service, pool, id, ctx, "manage");
  const stoppable = (id: string, ctx: AuthContext) => loadScheduleForActor(service, pool, id, ctx, "stop");

  return {
    async handleCreate(req: Request, ctx: AuthContext): Promise<Response> {
      const teamId = requireTeam(ctx);
      const body = await readJsonBody<Record<string, unknown>>(req);
      const title = typeof body.title === "string" ? body.title.trim() : "";
      const prompt = typeof body.prompt === "string" ? body.prompt.trim() : "";
      if (!title) throw new ValidationError("title is required", { title: "required" });
      if (!prompt) throw new ValidationError("prompt is required", { prompt: "required" });
      if (prompt.length > MAX_SCHEDULE_PROMPT_CHARS) {
        throw new ValidationError(`prompt is too long (max ${MAX_SCHEDULE_PROMPT_CHARS} chars)`, {
          prompt: `max ${MAX_SCHEDULE_PROMPT_CHARS} chars`,
        });
      }
      const timezone = typeof body.timezone === "string" && body.timezone ? body.timezone : "UTC";
      const recurrence = validatedRecurrence(body.recurrence, timezone);
      const projectId = typeof body.project_id === "string" ? body.project_id : null;
      // A schedule fires as its creator inside the bound project, so binding one
      // needs project EDIT access — the same bar as managing or firing it. No
      // access → 404 (no existence leak), view only → 403.
      if (projectId) await assertCanScheduleInProject(pool, projectId, ctx);
      const maxRuns = typeof body.max_runs === "number" ? body.max_runs : null;
      const model = optionalString(body, "model");
      const reasoningEffort = optionalString(body, "reasoning_effort");
      const created = await service.create({
        teamId,
        projectId,
        createdBy: ctx.userId,
        title,
        prompt,
        provider: optionalProvider(body),
        recurrence,
        timezone,
        maxRuns,
        model,
        reasoningEffort,
      });
      return jsonResponse(created, 201);
    },

    async handleList(req: Request, ctx: AuthContext): Promise<Response> {
      const teamId = requireTeam(ctx);
      const url = new URL(req.url);
      const projectId = url.searchParams.get("project_id");
      const statusParam = url.searchParams.get("status");
      const status = (["active", "paused", "completed", "archived"] as const).find((s) => s === statusParam);
      const rows = await service.list({ teamId, projectId: projectId ?? undefined, status });
      return jsonResponse({ scheduled_runs: await filterViewableSchedules(pool, rows, ctx) });
    },

    async handleGet(req: Request, ctx: AuthContext): Promise<Response> {
      requireTeam(ctx);
      const id = idFromPath(new URL(req.url).pathname);
      if (!id) throw new ValidationError("invalid scheduled run id");
      return jsonResponse(await viewable(id, ctx));
    },

    async handlePatch(req: Request, ctx: AuthContext): Promise<Response> {
      requireTeam(ctx);
      const id = idFromPath(new URL(req.url).pathname);
      if (!id) throw new ValidationError("invalid scheduled run id");
      const existing = await manageable(id, ctx);
      const body = await readJsonBody<Record<string, unknown>>(req);
      const patch: Parameters<SchedulingStore["update"]>[1] = {};
      if (typeof body.title === "string") patch.title = body.title.trim();
      if (typeof body.prompt === "string") {
        const prompt = body.prompt.trim();
        if (prompt.length > MAX_SCHEDULE_PROMPT_CHARS) {
          throw new ValidationError(`prompt is too long (max ${MAX_SCHEDULE_PROMPT_CHARS} chars)`, {
            prompt: `max ${MAX_SCHEDULE_PROMPT_CHARS} chars`,
          });
        }
        patch.prompt = prompt;
      }
      if (body.provider !== undefined) patch.provider = optionalProvider(body);
      if (body.model !== undefined) patch.model = optionalString(body, "model");
      if (body.reasoning_effort !== undefined) patch.reasoningEffort = optionalString(body, "reasoning_effort");
      if (typeof body.max_runs === "number" || body.max_runs === null) patch.maxRuns = body.max_runs as number | null;
      if (typeof body.timezone === "string") patch.timezone = body.timezone;
      if (body.recurrence !== undefined) {
        patch.recurrence = validatedRecurrence(body.recurrence, patch.timezone ?? existing.timezone);
      }
      const updated = await service.update(id, patch, ctx.userId);
      return jsonResponse(updated);
    },

    async handlePause(req: Request, ctx: AuthContext): Promise<Response> {
      requireTeam(ctx);
      const id = idFromPath(new URL(req.url).pathname, "/pause");
      if (!id) throw new ValidationError("invalid scheduled run id");
      const existing = await stoppable(id, ctx);
      const paused = (await service.pause(id)) ?? existing;
      // A creator who lost the project may stop the schedule but not read it
      // back: someone with access may have rewritten its prompt since.
      const [visible] = await filterViewableSchedules(pool, [paused], ctx);
      return jsonResponse(visible ?? { id: paused.id, status: paused.status });
    },

    async handleResume(req: Request, ctx: AuthContext): Promise<Response> {
      requireTeam(ctx);
      const id = idFromPath(new URL(req.url).pathname, "/resume");
      if (!id) throw new ValidationError("invalid scheduled run id");
      const existing = await manageable(id, ctx);
      const resumed = await service.resume(id);
      return jsonResponse(resumed ?? existing);
    },

    async handleDelete(req: Request, ctx: AuthContext): Promise<Response> {
      requireTeam(ctx);
      const id = idFromPath(new URL(req.url).pathname);
      if (!id) throw new ValidationError("invalid scheduled run id");
      await stoppable(id, ctx);
      await service.remove(id);
      return jsonResponse({ deleted: true });
    },

    async handleRunNow(req: Request, ctx: AuthContext): Promise<Response> {
      requireTeam(ctx);
      const id = idFromPath(new URL(req.url).pathname, "/run-now");
      if (!id) throw new ValidationError("invalid scheduled run id");
      const schedule = await manageable(id, ctx);
      if (!fire) throw new ValidationError("manual run is not available");
      const result = await fire(schedule);
      if (result.status === "duplicate") {
        return jsonResponse({ error: "a run for this instant already exists", code: "DUPLICATE" }, 409);
      }
      return jsonResponse({ status: result.status, execution_id: result.executionId }, 202);
    },

    async handleListExecutions(req: Request, ctx: AuthContext): Promise<Response> {
      requireTeam(ctx);
      const id = idFromPath(new URL(req.url).pathname, "/executions");
      if (!id) throw new ValidationError("invalid scheduled run id");
      await viewable(id, ctx);
      const url = new URL(req.url);
      const limit = Math.min(Number(url.searchParams.get("limit") ?? 50) || 50, 200);
      const rows = await service.listExecutions(id, { limit });
      return jsonResponse({ executions: rows });
    },
  };
}
