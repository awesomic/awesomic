import type Redis from "ioredis";
import type { PgPool } from "@/db/pool.ts";
import { publishChatSeen, publishUserEvent } from "@/events/user-event-bus.ts";
import { createLogger } from "@/shared/logger.ts";
import type { AuthContext, AuthHandler } from "./middleware/auth.ts";
import { withErrorHandler } from "./middleware/error-handler.ts";
import { createRateLimiter } from "./middleware/rate-limit.ts";
import { createTaskArchiveRoutes, type HumanTaskArchive } from "./routes/task-archive.ts";
import { createTaskNotificationFollowerRoutes } from "./routes/task-notification-followers.ts";
import { createTaskPinRoutes } from "./routes/task-pins.ts";
import { createTaskReadReceiptRoutes } from "./routes/task-read-receipts.ts";
import {
  TASK_READ_RECEIPT_PREAUTH_IP_MAX_REQUESTS_PER_MINUTE,
  TASK_READ_RECEIPT_USER_MAX_REQUESTS_PER_MINUTE,
} from "./task-read-receipt-rate-limit.ts";
import { matchRunId, notFoundResponse } from "./utils.ts";

const log = createLogger("task-notification-handlers");

interface ServerTaskNotificationHandlerDeps {
  pool: PgPool;
  redis: Redis;
  withAuth: (handler: AuthHandler) => (req: Request) => Promise<Response>;
  /** A person's task archives on both sides (Studio and the Marketplace), as `/human-archive` does. */
  humanArchive: HumanTaskArchive;
}

export function createServerTaskNotificationHandlers(deps: ServerTaskNotificationHandlerDeps) {
  const taskReadReceiptPreAuthRateLimiter = createRateLimiter(deps.redis, {
    maxRequests: TASK_READ_RECEIPT_PREAUTH_IP_MAX_REQUESTS_PER_MINUTE,
    windowSec: 60,
    prefix: "rl:task-read-receipt-ip:",
  });
  const taskReadReceiptRoutes = createTaskReadReceiptRoutes(
    deps.pool,
    {
      user: createRateLimiter(deps.redis, {
        maxRequests: TASK_READ_RECEIPT_USER_MAX_REQUESTS_PER_MINUTE,
        windowSec: 60,
        prefix: "rl:task-read-receipt-user:",
      }),
      userTask: createRateLimiter(deps.redis, {
        maxRequests: TASK_READ_RECEIPT_USER_MAX_REQUESTS_PER_MINUTE,
        windowSec: 60,
        prefix: "rl:task-read-receipt-user-task:",
      }),
    },
    (userId) =>
      publishUserEvent(deps.redis, userId, { type: "badges_stale", payload: {} }).catch((error) => {
        log.warn("badge invalidation failed after receipt write", { error: String(error) });
      }),
    (chatIds) =>
      Promise.all(chatIds.map((chatId) => publishChatSeen(deps.pool, deps.redis, chatId)))
        .then(() => undefined)
        .catch((error) => {
          log.warn("seen hint failed after receipt write", { error: String(error) });
        }),
  );
  const taskFollowerRoutes = createTaskNotificationFollowerRoutes(deps.pool);
  const taskArchiveRoutes = createTaskArchiveRoutes(deps.pool, deps.humanArchive);
  const taskPinRoutes = createTaskPinRoutes(deps.pool);
  const taskIdHandler = (
    suffix: string,
    handler: (req: Request, taskId: string, ctx: AuthContext) => Promise<Response>,
  ) =>
    withErrorHandler(
      deps.withAuth((req, ctx) => {
        const taskId = matchRunId(new URL(req.url).pathname, "/tasks/", suffix);
        return taskId ? handler(req, taskId, ctx) : Promise.resolve(notFoundResponse());
      }),
    );

  return {
    taskReadReceiptPreAuthRateLimiter,
    wrappedMarkTaskReadReceipt: taskIdHandler("/read", taskReadReceiptRoutes.markRead),
    wrappedMarkManyTaskReadReceipts: withErrorHandler(deps.withAuth(taskReadReceiptRoutes.markManyRead)),
    wrappedClearTaskReadReceipt: taskIdHandler("/read", taskReadReceiptRoutes.markUnread),
    wrappedArchiveTask: taskIdHandler("/archive", taskArchiveRoutes.archive),
    wrappedUnarchiveTask: taskIdHandler("/archive", taskArchiveRoutes.unarchive),
    wrappedUpdateTaskNotificationFollow: taskIdHandler("/notification-follow", taskFollowerRoutes.update),
    wrappedUpdateTaskPin: taskIdHandler("/pin", taskPinRoutes.update),
  };
}
