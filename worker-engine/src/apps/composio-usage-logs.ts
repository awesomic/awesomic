/**
 * Composio's record of what it ran and metered for our project (REST v3.1,
 * read-only): tool-execution logs and the tool-call usage meter. The daily
 * reconciliation reads both; nothing else does.
 *
 * Documented (docs.composio.dev, checked 2026-10-09):
 * - `POST /logs/tool_execution` `{limit, cursor, filters: [{field, operator, value}], time_range: {from, to}}`
 *   (epoch ms) → `{logs, next_cursor}`; each log has `id`, `timestamp`, `type`,
 *   `status` (`success` | `failed`), `metadata` (`credential_source`,
 *   `instant_charge` — an exact USD decimal string). `toolkit_slug` is a
 *   documented filter field.
 * - `GET /logs/tool_execution/{id}` adds `context.session_id`.
 * - `POST /project/usage/tool_calls` `{from, to, group_by, limit}` →
 *   `{total_quantity, groups: [{key, total_quantity}]}`. The docs say it counts
 *   every execution, successful or failed; the live meter (checked 2026-10-14)
 *   counts successful ones only. Quantities may arrive as numeric strings.
 *
 * Not confirmed until the Day-0 spike with a real key: where a list entry names
 * its tool and toolkit (the docs only say `metadata` carries "tool, toolkit,
 * user_id, connected_account_id"; read here as `metadata.tool_slug` /
 * `metadata.tool` and `metadata.toolkit_slug` / `metadata.toolkit`, a string or
 * `{slug}`; `metadata.user_id` is read as the Composio user the call ran as), whether list entries carry `context.session_id` (read when
 * present, else fetched per log), and the list page-size maximum.
 *
 * Checked against Production on 2026-11-13: `context.session_id` is the
 * tool-router session id we store — 190 rows the reconciliation billed from
 * 2026-10-22 to 2026-11-12, each only after that id matched one of our
 * `app_session_payers` rows, and for three of them the id opened as a
 * tool-router session of the same person (`trs_…`). The 964 list entries read
 * that day carried no `context` (so every session comes from the per-log read)
 * and named tool and toolkit as `metadata.tool` / `metadata.toolkit` `{slug}`.
 */
import { ComposioError, type ComposioTransport, isObject, malformed, nonEmptyString } from "./composio-client.ts";

export interface ComposioExecutionLog {
  id: string;
  /** Epoch ms of `timestamp`. */
  at: number;
  type: string;
  status: "success" | "failed";
  toolSlug: string | null;
  toolkit: string | null;
  /** The tool-router session the call ran in; null when this record does not say. */
  sessionId: string | null;
  /**
   * The Composio user the call ran as (`metadata.user_id`, `studio_user_<uuid>` for ours); null when
   * the record does not say. It names a person: never log it or put it in an alert or a summary.
   */
  userId: string | null;
  /** Provider cost of an Instant Tool call in USD; null when none was recorded. */
  instantChargeUsd: number | null;
  /** Ran on Composio's own provider account (an Instant Tool). */
  instant: boolean;
}

interface ComposioUsageTotals {
  total: number;
  groups: Array<{ key: string; total: number }>;
}

export interface ComposioUsageLogs {
  listExecutions(input: {
    fromMs: number;
    toMs: number;
    toolkit?: string;
    cursor?: string | null;
    limit?: number;
  }): Promise<{ logs: ComposioExecutionLog[]; nextCursor: string | null }>;
  getExecution(id: string): Promise<ComposioExecutionLog>;
  toolCallUsage(input: {
    fromMs: number;
    toMs: number;
    groupBy?: "toolkit_slug" | "tool_slug" | "session_id";
    limit?: number;
  }): Promise<ComposioUsageTotals>;
}

const DEFAULT_PAGE_SIZE = 100;
const USAGE_GROUP_LIMIT = 1000;

function slugOf(value: unknown): string | null {
  if (nonEmptyString(value)) return value;
  if (isObject(value) && nonEmptyString(value.slug)) return value.slug;
  return null;
}

function quantity(value: unknown, what: string): number {
  const parsed = typeof value === "number" ? value : typeof value === "string" ? Number(value) : Number.NaN;
  if (!Number.isFinite(parsed) || parsed < 0) throw malformed(what);
  return parsed;
}

function parseUsd(value: unknown): number | null {
  if (typeof value !== "string" && typeof value !== "number") return null;
  const parsed = Number(value);
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : null;
}

export function parseExecutionLog(value: unknown): ComposioExecutionLog {
  if (!isObject(value) || !nonEmptyString(value.id)) throw malformed("execution log");
  const at = nonEmptyString(value.timestamp) ? Date.parse(value.timestamp) : Number.NaN;
  if (!Number.isFinite(at)) throw malformed("execution log timestamp");
  if (value.status !== "success" && value.status !== "failed") throw malformed("execution log status");
  const metadata = isObject(value.metadata) ? value.metadata : {};
  const context = isObject(value.context) ? value.context : {};
  const toolSlug = slugOf(metadata.tool_slug) ?? slugOf(metadata.tool);
  const toolkit = slugOf(metadata.toolkit_slug) ?? slugOf(metadata.toolkit);
  const instantChargeUsd = parseUsd(metadata.instant_charge);
  return {
    id: value.id,
    at,
    type: typeof value.type === "string" ? value.type : "",
    status: value.status,
    toolSlug: toolSlug ? toolSlug.toUpperCase() : null,
    toolkit: toolkit ? toolkit.toLowerCase() : null,
    sessionId: nonEmptyString(context.session_id) ? context.session_id : null,
    userId: nonEmptyString(metadata.user_id) ? metadata.user_id : null,
    instantChargeUsd,
    instant: metadata.credential_source === "instant_account" || (instantChargeUsd ?? 0) > 0,
  };
}

function parseLogPage(body: unknown): { logs: ComposioExecutionLog[]; nextCursor: string | null } {
  if (!isObject(body) || !Array.isArray(body.logs)) throw malformed("execution log list");
  const next = body.next_cursor;
  if (next !== undefined && next !== null && typeof next !== "string") throw malformed("execution log cursor");
  return { logs: body.logs.map(parseExecutionLog), nextCursor: nonEmptyString(next) ? next : null };
}

function parseUsage(body: unknown): ComposioUsageTotals {
  if (!isObject(body)) throw malformed("tool call usage");
  const groups = Array.isArray(body.groups) ? body.groups : [];
  return {
    total: quantity(body.total_quantity, "tool call usage total"),
    groups: groups.map((group) => {
      if (!isObject(group) || typeof group.key !== "string") throw malformed("tool call usage group");
      return { key: group.key, total: quantity(group.total_quantity, "tool call usage group total") };
    }),
  };
}

export function createComposioUsageLogs(transport: ComposioTransport): ComposioUsageLogs {
  const { request } = transport;
  return {
    async listExecutions({ fromMs, toMs, toolkit, cursor, limit }) {
      return parseLogPage(
        await request("POST", "/logs/tool_execution", {
          limit: limit ?? DEFAULT_PAGE_SIZE,
          cursor: cursor ?? null,
          time_range: { from: fromMs, to: toMs },
          ...(toolkit ? { filters: [{ field: "toolkit_slug", operator: "==", value: toolkit }] } : {}),
        }),
      );
    },

    async getExecution(id) {
      const log = parseExecutionLog(await request("GET", `/logs/tool_execution/${encodeURIComponent(id)}`));
      if (log.id !== id) throw new ComposioError("Composio returned a different execution log", 0, "log_mismatch");
      return log;
    },

    async toolCallUsage({ fromMs, toMs, groupBy, limit }) {
      return parseUsage(
        await request("POST", "/project/usage/tool_calls", {
          from: fromMs,
          to: toMs,
          ...(groupBy ? { group_by: groupBy } : {}),
          limit: limit ?? USAGE_GROUP_LIMIT,
        }),
      );
    },
  };
}
