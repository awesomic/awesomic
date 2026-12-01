import type Redis from "ioredis";
import type { PgPool } from "@/db/pool.ts";
import { createLogger } from "@/shared/logger.ts";

const log = createLogger("chat-push-coalescer");
export const CHAT_PUSH_WINDOW_MS = 30000;
export type ChatPushWindow = Date | string | null;
/** One set read for all fan-out recipients; send-time ledger still owns delivery admission. */
export async function loadChatPushWindows(
  pool: Pick<PgPool, "query">,
  chatId: string,
  userIds: readonly string[],
): Promise<Map<string, ChatPushWindow>> {
  const result = await pool.query<{ user_id: string; created_at: Date | string }>(
    `SELECT DISTINCT ON (user_id) user_id,created_at FROM push_deliveries WHERE task_id=$1 AND user_id=ANY($2::uuid[]) AND event IN ('message','mention') AND outcome IN ('sent','attempting') ORDER BY user_id,created_at DESC`,
    [chatId, userIds],
  );
  return new Map(result.rows.map((row) => [row.user_id, row.created_at]));
}
export function createChatPushCoalescer(deps: {
  pool: Pick<PgPool, "query">;
  redis?: Pick<Redis, "set" | "pttl">;
  now: () => Date;
  schedule?: (callback: () => Promise<void>, delay: number) => unknown;
}) {
  const pending = new Set<string>(),
    localWindows = new Map<string, number>();
  const latestFor = async (userId: string, chatId: string) =>
    (
      await deps.pool.query<{ created_at: Date | string }>(
        `SELECT created_at FROM push_deliveries WHERE user_id=$1 AND task_id=$2 AND event IN ('message','mention') AND outcome IN ('sent','attempting') ORDER BY created_at DESC LIMIT 1`,
        [userId, chatId],
      )
    ).rows[0]?.created_at ?? null;
  const schedule =
    deps.schedule ??
    ((callback, delay) => {
      const timer = setTimeout(
        () => void callback().catch((error) => log.warn("chat summary failed", { error: String(error) })),
        delay,
      );
      timer.unref?.();
      return timer;
    });
  return async (
    userId: string,
    chatId: string,
    send: () => Promise<void>,
    summary: (since: Date) => Promise<void>,
    knownLatest?: ChatPushWindow,
  ) => {
    const key = `chat:push-window:${userId}:${chatId}`,
      latest = knownLatest === undefined ? await latestFor(userId, chatId) : knownLatest;
    const wait = Math.max(
      0,
      latest ? CHAT_PUSH_WINDOW_MS - (deps.now().getTime() - new Date(latest).getTime()) : 0,
      (localWindows.get(key) ?? 0) - deps.now().getTime(),
    );
    let claim = false;
    if (wait === 0) {
      if (deps.redis) claim = (await deps.redis.set(key, "1", "PX", CHAT_PUSH_WINDOW_MS, "NX")) === "OK";
      else {
        claim = true;
        localWindows.set(key, deps.now().getTime() + CHAT_PUSH_WINDOW_MS);
      }
    }
    if (claim) {
      await send();
      return;
    }
    if (pending.has(key)) return;
    if (
      deps.redis &&
      (await deps.redis.set(`${key}:summary`, "1", "PX", (wait || CHAT_PUSH_WINDOW_MS) + 1000, "NX")) !== "OK"
    )
      return;
    pending.add(key);
    const fire = async (): Promise<void> => {
      let rescheduled = false;
      try {
        if (deps.redis) {
          const remaining = await deps.redis.pttl(key);
          if (remaining > 0) {
            schedule(fire, remaining);
            rescheduled = true;
            return;
          }
          if ((await deps.redis.set(key, "1", "PX", CHAT_PUSH_WINDOW_MS, "NX")) !== "OK") {
            schedule(fire, Math.max(1, await deps.redis.pttl(key)));
            rescheduled = true;
            return;
          }
        }
        // A competing worker may have written its winning delivery after our first read.
        const ledger = await latestFor(userId, chatId);
        const since = ledger
          ? new Date(ledger)
          : latest
            ? new Date(latest)
            : new Date(deps.now().getTime() - CHAT_PUSH_WINDOW_MS);
        localWindows.set(key, deps.now().getTime() + CHAT_PUSH_WINDOW_MS);
        await summary(since);
      } finally {
        if (!rescheduled) pending.delete(key);
      }
    };
    try {
      schedule(fire, wait || CHAT_PUSH_WINDOW_MS);
    } catch (error) {
      pending.delete(key);
      throw error;
    }
  };
}
