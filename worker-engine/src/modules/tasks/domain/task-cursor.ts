/**
 * The Tasks list's page cursor: the last row's sort value and id (`shared/boundary-cursor.ts`), so a task
 * updated (or its cost grown) between two pages cannot move the boundary.
 */

import {
  type BoundaryCursor,
  type BoundaryValueKind,
  decodeBoundaryCursor,
  encodeBoundaryCursor,
} from "@/shared/boundary-cursor.ts";
import type { TaskSortKey } from "./task.ts";

export type TaskCursor = BoundaryCursor<TaskSortKey>;

function valueKind(sort: TaskSortKey): BoundaryValueKind {
  switch (sort) {
    case "updated":
    case "created":
      return "timestamp";
    case "title":
      return "text";
    case "cost":
    case "turns":
    case "failures":
      return "number";
  }
}

export const encodeTaskCursor = (cursor: TaskCursor): string => encodeBoundaryCursor(cursor);

/** Absent → null; present but malformed, or made under another sort → a 400. */
export const decodeTaskCursor = (raw: string | null, sort: TaskSortKey): TaskCursor | null =>
  decodeBoundaryCursor(raw, sort, valueKind(sort));
