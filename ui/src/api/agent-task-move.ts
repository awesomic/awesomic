/**
 * `POST /tasks/:taskId/agent-move` — a person placing an AI task on the My Tasks board.
 *
 * An AI task's column is `tasks.status`, so the worker writes it and decides everything: which
 * columns it accepts (it refuses a move whose Memory transfer has not landed), whether parking it
 * also stopped the agent, and which column the task ends up in. That last one is what this reads:
 * the answer is the worker's, not the column the drop asked for, because a write that lost a race
 * with a turn claim settles somewhere else.
 */

import * as v from "valibot";
import { ApiError, request } from "./client";
import { HOME_COLUMNS, type HomeColumn } from "./home";
import { PLAN_REQUIRED_CODE } from "./task-start";

/**
 * The route's answer, parsed. Both fields are load-bearing and neither may be guessed: a `200`
 * carrying something else is not a move the board can place a card by, so it fails here as a
 * `schema_mismatch` instead of reading a property off `null` and pretending the drop's column won.
 */
const AgentTaskMoveSchema = v.object({
  column: v.picklist(HOME_COLUMNS),
  interrupted: v.optional(v.boolean(), false),
});

/**
 * Moving an AI task does not land where it was asked to, every time, so the answer is read and
 * applied rather than assumed. `retry: false` for the same reason the Marketplace move has it: a
 * retried move would fight the card's snap-back.
 *
 * A malformed answer rejects like any other failure, and the caller snaps the card back and re-reads
 * the board, which is the only honest answer to "where did it actually go" that this client does not have.
 */
export async function moveAgentTask(taskId: string, column: HomeColumn) {
  return request<v.InferOutput<typeof AgentTaskMoveSchema>>(`/tasks/${encodeURIComponent(taskId)}/agent-move`, {
    method: "POST",
    body: { column },
    retry: false,
    schema: AgentTaskMoveSchema,
  });
}

/**
 * The worker's refusal of a move, in its own words: a `ConflictError` while a Memory transfer is
 * still moving or the task waits for a plan, a `ValidationError` when the task has no agent to
 * place, or the plan guard's `plan_required`. All carry the sentence in `message`
 * (`WorkerError.toJSON()`), so it is read here and nowhere else. `null` for anything else — a
 * network failure or a 5xx is not a refusal, and the board says its own line.
 */
export function agentMoveRefusal(error: unknown): string | null {
  if (!(error instanceof ApiError) || !error.body || typeof error.body !== "object") return null;
  const body = error.body as Record<string, unknown>;
  const refusal =
    error.status === 409 ||
    (error.status === 400 && body.code === "VALIDATION_ERROR") ||
    (error.status === 403 && body.code === PLAN_REQUIRED_CODE);
  if (!refusal) return null;
  return typeof body.message === "string" && body.message.trim() ? body.message : null;
}
