/**
 * The page cursor of a list ordered by a sortable column: the last row's sort value and id, encoded in the
 * cursor itself. A cursor that named only the id would read that row's value again when the next page is
 * asked for, so a row changed in between would move the boundary and show or skip rows. The cursor is
 * opaque to callers and validated here: a malformed one is a 400, never a silent first page. The Tasks and
 * Projects lists both build theirs on it.
 */

import { ValidationError } from "@/shared/errors.ts";
import { isValidUUID } from "@/shared/validation.ts";

/** What a sort's boundary value looks like as text. */
export type BoundaryValueKind = "timestamp" | "text" | "number";

export interface BoundaryCursor<S extends string> {
  /** The sort the cursor was made under; another sort cannot continue it. */
  sort: S;
  /** The boundary row's sort value as text (a timestamp, a name or a number, by sort). */
  value: string;
  id: string;
}

const MAX_VALUE_LENGTH = 400;
/** `timestamptz::text`: `2026-11-28 17:48:50.162123+00`, in whatever offset the session uses. */
const TIMESTAMP = /^(\d{4})-(\d{2})-(\d{2}) (\d{2}):(\d{2}):(\d{2})(?:\.\d{1,6})?[+-](\d{2})(?::(\d{2}))?$/;
const NUMBER = /^-?\d{1,18}(?:\.\d{1,6})?$/;

/** Each component in range, the offset within PostgreSQL's +-15:59, and the day real for its month (`Date.parse` would roll 2026-02-31 over to March, and PostgreSQL then refuses it). */
function isCalendarTimestamp(value: string): boolean {
  const match = TIMESTAMP.exec(value);
  if (!match) return false;
  const [year, month, day, hour, minute, second, offsetHour, offsetMinute] = match
    .slice(1)
    .map((part) => Number(part ?? 0)) as [number, number, number, number, number, number, number, number];
  const daysInMonth = new Date(Date.UTC(year, month, 0)).getUTCDate();
  return (
    month >= 1 &&
    month <= 12 &&
    day >= 1 &&
    day <= daysInMonth &&
    hour <= 23 &&
    minute <= 59 &&
    second <= 59 &&
    offsetHour <= 15 &&
    offsetMinute <= 59
  );
}

function validValue(kind: BoundaryValueKind, value: string): boolean {
  if (value.length > MAX_VALUE_LENGTH) return false;
  switch (kind) {
    case "timestamp": {
      return isCalendarTimestamp(value);
    }
    case "text":
      return true;
    case "number":
      return NUMBER.test(value);
  }
}

export function encodeBoundaryCursor<S extends string>(cursor: BoundaryCursor<S>): string {
  return Buffer.from(JSON.stringify({ s: cursor.sort, k: cursor.value, id: cursor.id }), "utf8").toString("base64url");
}

/** Absent → null; present but malformed, or made under another sort → a 400. */
export function decodeBoundaryCursor<S extends string>(
  raw: string | null,
  sort: S,
  kind: BoundaryValueKind,
): BoundaryCursor<S> | null {
  if (raw === null || raw === "") return null;
  try {
    const parsed = JSON.parse(Buffer.from(raw, "base64url").toString("utf8")) as {
      s?: unknown;
      k?: unknown;
      id?: unknown;
    };
    if (
      parsed.s === sort &&
      typeof parsed.k === "string" &&
      validValue(kind, parsed.k) &&
      typeof parsed.id === "string" &&
      isValidUUID(parsed.id)
    ) {
      return { sort, value: parsed.k, id: parsed.id.toLowerCase() };
    }
  } catch {
    // falls through to the refusal below
  }
  throw new ValidationError("cursor is invalid", { cursor: "invalid" });
}
