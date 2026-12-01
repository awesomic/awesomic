/**
 * The Projects list's page cursor: the last row's sort value and id (`shared/boundary-cursor.ts`), so a
 * project renamed, updated or recounted between two pages cannot move the boundary.
 */

import {
  type BoundaryCursor,
  type BoundaryValueKind,
  decodeBoundaryCursor,
  encodeBoundaryCursor,
} from "@/shared/boundary-cursor.ts";
import type { ProjectSortKey } from "./project.ts";

export type ProjectCursor = BoundaryCursor<ProjectSortKey>;

function valueKind(sort: ProjectSortKey): BoundaryValueKind {
  switch (sort) {
    case "updated":
    case "created":
      return "timestamp";
    case "name":
      return "text";
    case "members":
    case "tasks":
    case "files":
    case "sites":
    case "cost":
      return "number";
  }
}

export const encodeProjectCursor = (cursor: ProjectCursor): string => encodeBoundaryCursor(cursor);

/** Absent → null; present but malformed, or made under another sort → a 400. */
export const decodeProjectCursor = (raw: string | null, sort: ProjectSortKey): ProjectCursor | null =>
  decodeBoundaryCursor(raw, sort, valueKind(sort));
