import * as v from "valibot";
import { ApiError, request } from "./client";

/**
 * `POST /tasks/:taskId/start` — Start task (worker `api/routes/task-start.ts`). Runs a task's
 * saved first message once the account has a plan. `started` is false on a repeat click, or
 * when the hold had no saved message and the task went back to a draft (`sessionId` null).
 */
const StartHeldTaskSchema = v.object({
  started: v.boolean(),
  sessionId: v.nullable(v.string()),
  messageId: v.nullable(v.string()),
});
type StartHeldTaskResult = v.InferOutput<typeof StartHeldTaskSchema>;

export function startHeldTask(taskId: string): Promise<StartHeldTaskResult> {
  return request<StartHeldTaskResult>(`/tasks/${encodeURIComponent(taskId)}/start`, {
    method: "POST",
    schema: StartHeldTaskSchema,
    // A retried POST could start the turn the first one already queued; the server answers a
    // repeat with the same turn anyway, but the client never resends on its own.
    retry: false,
  });
}

/** The plan guard's refusal for a Free member of a per-member team (worker `plan-write-guard.ts`). */
export const PLAN_REQUIRED_CODE = "plan_required";

/**
 * What a refused Start means for the page:
 * - `no_plan`: the account still can't run (402, or the plan guard's 403) — show Choose a plan.
 * - `not_creator`: someone other than the task's creator pressed Start (403).
 * - `changed`: the task changed under the click (400/409: still saving, now a draft, already
 *   started) — reload it and say why, in the server's words.
 * - `failed`: anything else.
 */
export type StartHeldTaskRefusal =
  | { kind: "no_plan" }
  | { kind: "not_creator"; message: string }
  | { kind: "changed"; message: string }
  | { kind: "failed" };

export function classifyStartHeldTaskError(error: unknown): StartHeldTaskRefusal {
  if (!(error instanceof ApiError) || error.kind !== "http") return { kind: "failed" };
  const body = (error.body ?? {}) as { code?: unknown; message?: unknown };
  const message = typeof body.message === "string" && body.message.trim() ? body.message : error.message;
  if (error.status === 402) return { kind: "no_plan" };
  if (error.status === 403)
    return body.code === PLAN_REQUIRED_CODE ? { kind: "no_plan" } : { kind: "not_creator", message };
  if (error.status === 400 || error.status === 409) return { kind: "changed", message };
  return { kind: "failed" };
}
