// Not in the open-source edition. Private source: same path.
// No Cursor ledger here: usage reports get no Cursor rows (same as an empty ledger).
import type { UsageWindowFilters } from "../usage-filters.ts";

/** Prefix of every Cursor-routed model id (same as the private module). */
export const CURSOR_MODEL_PREFIX = "cursor/";
/** SQL `LIKE` pattern matching a Cursor-routed `usage_records.model` (same as the private module). */
export const CURSOR_USAGE_MODEL_LIKE = `${CURSOR_MODEL_PREFIX}%`;

/** There is no ledger here, so it never replaces the attributable Cursor usage rows. */
export function cursorLedgerAppliesTo(_filters: UsageWindowFilters): boolean {
  return false;
}

export type CursorLedgerModelRow = any;
export type CursorLedgerSummaryRow = any;

export function buildCursorLedgerModelSql(..._args: unknown[]): { sql: string; params: unknown[] } | null {
  return null;
}

export function buildCursorLedgerSummarySql(..._args: unknown[]): { sql: string; params: unknown[] } | null {
  return null;
}
