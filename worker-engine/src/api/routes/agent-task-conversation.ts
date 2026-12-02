import { countsTowardConversationPage, serializeTaskConversationRow } from "@/agent/task-conversation-display.ts";
import {
  decodeTaskConversationCursor,
  encodeTaskConversationCursor,
  loadTaskConversationRows,
  loadTaskConversationToolResultSeqs,
  orderKeyFromRow,
  parseTaskConversationIncludeAuthor,
  parseTaskConversationIncludeProviderAuthAccount,
  parseTaskConversationIncludeProviderAuthFailure,
  parseTaskConversationIncludeResult,
  parseTaskConversationIncludeToolCalls,
  parseTaskConversationLimit,
  TASK_CONVERSATION_INCLUDE_AUTHOR_QUERY_PARAM,
  TASK_CONVERSATION_INCLUDE_PROVIDER_AUTH_ACCOUNT_QUERY_PARAM,
  TASK_CONVERSATION_INCLUDE_PROVIDER_AUTH_FAILURE_QUERY_PARAM,
  TASK_CONVERSATION_INCLUDE_RESULT_QUERY_PARAM,
  TASK_CONVERSATION_INCLUDE_TOOL_CALLS_QUERY_PARAM,
  TASK_CONVERSATION_MAX_LIMIT,
  type TaskConversationOrderKey,
  type TaskConversationPage,
} from "@/agent/task-conversation-query.ts";
import { buildTaskConversationDisplayItems, toolCallsWithoutResult } from "@/agent/task-conversation-tool-groups.ts";
import type { AuthContext } from "@/api/middleware/auth.ts";
import { requireTaskViewer } from "@/api/middleware/require-owner.ts";
import { jsonResponse } from "@/api/utils.ts";
import type { PgPool } from "@/db/pool.ts";
import { isValidUUID, UnauthorizedError, ValidationError } from "@/shared/index.ts";

export const AGENT_TASK_CONVERSATION_ROUTE_PATH = "/agent/tasks/:taskId(uuid)/conversation";
// Bounds one request to ~6,000 raw rows in memory; at Production's ~54 raw rows per readable message that still fills a 50-item page.
export const TASK_CONVERSATION_MAX_SCAN_QUERIES = 12;

type AuthorizeTask = (pool: PgPool, taskId: string, ctx: AuthContext) => Promise<void>;
type LoadPage = (
  pool: PgPool,
  input: { taskId: string; limit: number; cursor?: TaskConversationOrderKey },
) => Promise<TaskConversationPage>;

interface AgentTaskConversationDeps {
  authorizeTask?: AuthorizeTask;
  loadPage?: LoadPage;
  loadToolResultSeqs?: typeof loadTaskConversationToolResultSeqs;
}

const TASK_CONVERSATION_PATH_PATTERN = /^\/agent\/tasks\/([0-9a-f-]+)\/conversation$/i;

export function createAgentTaskConversationHandler(pool: PgPool, deps: AgentTaskConversationDeps = {}) {
  const authorizeTask = deps.authorizeTask ?? requireTaskViewer;
  const loadPage = deps.loadPage ?? loadTaskConversationRows;
  const loadToolResultSeqs = deps.loadToolResultSeqs ?? loadTaskConversationToolResultSeqs;

  return async function handleAgentTaskConversation(req: Request, ctx: AuthContext): Promise<Response> {
    const url = new URL(req.url);
    if (url.searchParams.has("access_token")) {
      throw new UnauthorizedError("access_token query authentication is not accepted for task conversation history");
    }
    const taskId = url.pathname.match(TASK_CONVERSATION_PATH_PATTERN)?.[1];
    if (!taskId || !isValidUUID(taskId)) {
      throw new ValidationError("task_id must be a valid UUID", { task_id: "must be a valid UUID" });
    }
    const limit = parseTaskConversationLimit(url.searchParams.get("limit"));
    const includeAuthor = parseTaskConversationIncludeAuthor(
      url.searchParams.getAll(TASK_CONVERSATION_INCLUDE_AUTHOR_QUERY_PARAM),
    );
    const includeToolCalls = parseTaskConversationIncludeToolCalls(
      url.searchParams.getAll(TASK_CONVERSATION_INCLUDE_TOOL_CALLS_QUERY_PARAM),
    );
    const includeResult = parseTaskConversationIncludeResult(
      url.searchParams.getAll(TASK_CONVERSATION_INCLUDE_RESULT_QUERY_PARAM),
    );
    const includeProviderAuthFailure = parseTaskConversationIncludeProviderAuthFailure(
      url.searchParams.getAll(TASK_CONVERSATION_INCLUDE_PROVIDER_AUTH_FAILURE_QUERY_PARAM),
    );
    const includeProviderAuthAccount = parseTaskConversationIncludeProviderAuthAccount(
      url.searchParams.getAll(TASK_CONVERSATION_INCLUDE_PROVIDER_AUTH_ACCOUNT_QUERY_PARAM),
    );

    // Authorization is deliberately first: no session/message query or cursor
    // resolution may reveal anything about a task the caller cannot view.
    await authorizeTask(pool, taskId, ctx);

    const rawCursor = url.searchParams.get("cursor");
    let cursor = rawCursor ? decodeTaskConversationCursor(rawCursor, taskId) : undefined;
    const collectedRows: TaskConversationPage["rows"] = [];
    let scannedCursor: string | null = null;
    let rawHasMore = false;
    let counted = 0;

    for (let queryCount = 0; queryCount < TASK_CONVERSATION_MAX_SCAN_QUERIES; queryCount += 1) {
      const page = await loadPage(pool, {
        taskId,
        limit: TASK_CONVERSATION_MAX_LIMIT,
        ...(cursor ? { cursor } : {}),
      });
      const projected = page.rows.flatMap((row) => {
        const item = serializeTaskConversationRow(row, { includeAuthor });
        return item ? [{ item, row }] : [];
      });
      collectedRows.unshift(...page.rows);
      counted += projected.filter(({ item }) => countsTowardConversationPage(item)).length;
      scannedCursor = page.nextCursor;
      rawHasMore = page.hasMore;

      if (counted >= limit + 1 || !page.hasMore || !page.nextCursor) break;
      cursor = decodeTaskConversationCursor(page.nextCursor, taskId);
    }

    // A call whose result sits on a newer page still needs its group to reach that result.
    const toolResultSeqs = await loadToolResultSeqs(pool, toolCallsWithoutResult(collectedRows));
    const collected = buildTaskConversationDisplayItems(
      collectedRows,
      { includeAuthor, includeToolCalls, includeResult, includeProviderAuthFailure, includeProviderAuthAccount },
      toolResultSeqs,
    );
    const countedIndexes = collected.flatMap((entry, index) =>
      countsTowardConversationPage(entry.item) ? [index] : [],
    );
    // When older history exists, start at the oldest counted item kept on this
    // page. This keeps a group that may continue into older rows together for
    // the next page instead of returning a split prefix here.
    if (countedIndexes.length > 0 && (rawHasMore || countedIndexes.length > limit)) {
      const oldestKeptIndex = countedIndexes[Math.max(0, countedIndexes.length - limit)] as number;
      const retained = collected.slice(oldestKeptIndex);
      const first = collected[oldestKeptIndex];
      const hasMore = oldestKeptIndex > 0 || rawHasMore;
      return jsonResponse({
        items: retained.map(({ item }) => item),
        next_cursor: hasMore && first ? encodeTaskConversationCursor(taskId, orderKeyFromRow(first.row)) : null,
        has_more: hasMore,
      });
    }

    // No counted item (or none older remains): when the scan budget ran out
    // inside a tool run, the oldest group may continue into older rows. The next
    // page returns that remainder as an adjacent group; nothing is lost or repeated.
    return jsonResponse({
      items: collected.map(({ item }) => item),
      next_cursor: rawHasMore ? scannedCursor : null,
      has_more: rawHasMore,
    });
  };
}
