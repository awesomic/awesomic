import * as v from "valibot";
import { request } from "./client";
import { TASK_HOLD_REASONS } from "./schemas";

export const HOME_COLUMNS = ["on_hold", "active", "done"] as const;
/** A planning card's state; mirrors `PLANNING_CARD_STATES` in the worker's brief planner. */
export const PLANNING_CARD_STATES = ["waiting", "ready"] as const;
export type HomeColumn = (typeof HOME_COLUMNS)[number];
export const HOME_COLUMN_LABELS: Record<HomeColumn, string> = { on_hold: "On hold", active: "Active", done: "Done" };

const HomeParticipantSchema = v.object({
  /** `teammate`: a member of the viewer's own team the task was assigned to. */
  kind: v.picklist(["agent", "talent", "teammate"]),
  id: v.string(),
  name: v.string(),
  avatarUrl: v.nullable(v.string()),
  state: v.string(),
});

const HomeChildSchema = v.object({
  id: v.string(),
  name: v.string(),
  state: v.string(),
});

export const HomeTaskSchema = v.object({
  chatCount: v.optional(v.number()),
  primaryChatId: v.optional(v.nullable(v.string())),
  id: v.string(),
  title: v.string(),
  projectId: v.nullable(v.string()),
  projectName: v.nullable(v.string()),
  source: v.picklist(["agent", "human"]),
  column: v.picklist(HOME_COLUMNS),
  sourceStatus: v.string(),
  attentionReason: v.nullable(v.string()),
  needsYou: v.boolean(),
  lastActivityAt: v.string(),
  excerpt: v.string(),
  unread: v.boolean(),
  participants: v.array(HomeParticipantSchema),
  children: v.array(HomeChildSchema),
  /**
   * Set only on a task saved On hold by the turn gate; only its creator may start it. `plannerBrief`: a
   * Planner brief held until a trial or a plan is paid (#4973), sent from its task page, never started.
   */
  hold: v.optional(
    v.nullable(
      v.object({
        reason: v.picklist(TASK_HOLD_REASONS),
        createdBy: v.nullable(v.string()),
        plannerBrief: v.optional(v.boolean(), false),
      }),
    ),
    null,
  ),
  /**
   * Set only while the task's brief is being planned: waiting for answers (with how many of the
   * asked questions are answered) or ready to build. The card's sentence is `attentionReason`.
   */
  planning: v.optional(
    v.nullable(v.object({ state: v.picklist(PLANNING_CARD_STATES), answered: v.number(), asked: v.number() })),
    null,
  ),
  /** Set only on a Marketplace card: the task's page in the customer's Awesomic web app. */
  previousWorkspaceUrl: v.optional(v.nullable(v.string()), null),
});

const HomeColumnPageSchema = v.object({
  items: v.array(HomeTaskSchema),
  total: v.number(),
  nextCursor: v.nullable(v.string()),
});

export const HomeResponseSchema = v.object({
  columns: v.object({
    onHold: HomeColumnPageSchema,
    active: HomeColumnPageSchema,
    done: HomeColumnPageSchema,
  }),
});

export const ImportProgressSchema = v.object({
  eligible: v.optional(v.boolean(), true),
  state: v.picklist(["idle", "importing", "done", "failed"]),
  done: v.number(),
  total: v.number(),
  teamName: v.string(),
  projectCount: v.number(),
  taskCount: v.number(),
});

export type HomeTask = v.InferOutput<typeof HomeTaskSchema>;

export type HomeResponse = v.InferOutput<typeof HomeResponseSchema>;
export type ImportProgress = v.InferOutput<typeof ImportProgressSchema>;

export function homeColumnKey(column: HomeColumn): keyof HomeResponse["columns"] {
  return column === "on_hold" ? "onHold" : column;
}

/** `source`: the My Tasks Agent / Human switch; the server filters before paging, so totals match. */
export function fetchHome(
  column?: HomeColumn,
  cursor?: string | null,
  source?: HomeTask["source"],
): Promise<HomeResponse> {
  const query = new URLSearchParams();
  if (column) query.set("column", column);
  if (cursor) query.set("cursor", cursor);
  if (source) query.set("source", source);
  const suffix = query.size > 0 ? `?${query.toString()}` : "";
  return request<HomeResponse>(`/home${suffix}`, { schema: HomeResponseSchema });
}

export function fetchImportStatus(): Promise<ImportProgress> {
  return request<ImportProgress>("/marketplace/import/status", { schema: ImportProgressSchema });
}

export function confirmImport(): Promise<ImportProgress> {
  return request<ImportProgress>("/marketplace/import/confirm", {
    method: "POST",
    schema: ImportProgressSchema,
  });
}

export async function markHumanTaskRead(taskId: string): Promise<void> {
  await request(`/tasks/${encodeURIComponent(taskId)}/human-mark-read`, { method: "POST" });
}
