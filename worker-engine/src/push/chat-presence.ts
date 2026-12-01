import type Redis from "ioredis";
export function chatPresenceKey(userId: string, chatId: string): string {
  return `chat:focused:${userId}:${chatId}`;
}
export async function isChatFocused(
  redis: Pick<Redis, "exists"> | undefined,
  userId: string,
  chatId: string,
): Promise<boolean> {
  return redis ? (await redis.exists(chatPresenceKey(userId, chatId))) === 1 : false;
}

/** Batch focus keys once for a fanout; fallback clients retain bounded-parallel checks. */
export async function focusedChatUsers(
  redis: (Pick<Redis, "exists"> & { mget?: (...keys: string[]) => Promise<(string | null)[]> }) | undefined,
  userIds: readonly string[],
  chatId: string,
): Promise<Set<string>> {
  if (!redis || !userIds.length) return new Set();
  if (redis.mget) {
    const values = await redis.mget(...userIds.map((id) => chatPresenceKey(id, chatId)));
    return new Set(userIds.filter((_, index) => values[index] !== null));
  }
  const found = new Set<string>();
  for (let offset = 0; offset < userIds.length; offset += 8)
    await Promise.all(
      userIds.slice(offset, offset + 8).map(async (id) => {
        if (await isChatFocused(redis, id, chatId)) found.add(id);
      }),
    );
  return found;
}
