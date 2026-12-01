import { expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { createChatMessageNotifier } from "./chat-message-notifier.ts";
import type { TaskMentionNotifierDependencies } from "./task-mention-notifier.ts";
import type { TaskPushToRecipient } from "./task-push-recipient.ts";

const author = randomUUID(),
  peer = randomUUID(),
  mentioned = randomUUID(),
  removed = randomUUID(),
  chatId = randomUUID();
function harness(flag = true, read = false) {
  const delivered: TaskPushToRecipient[] = [],
    decisions: unknown[] = [];
  const deps = {
    pool: {
      query: async (sql: string, _args: unknown[]) => {
        if (sql.includes("AS author_name"))
          return {
            rows: [
              {
                kind: "group_chat",
                parent_task_id: null,
                title: "Group",
                team_id: randomUUID(),
                feature_flags: { chat_v1: flag },
                author_name: "Ana",
                created_at: new Date(1000),
              },
            ],
          };
        if (sql.includes("WITH target AS MATERIALIZED"))
          return { rows: [peer, mentioned].map((user_id) => ({ user_id, is_member: true })) };
        if (sql.includes("level FROM users"))
          return { rows: [peer, mentioned].map((user_id) => ({ user_id, level: "all" })) };
        if (sql.includes("FROM push_deliveries")) return { rows: [] };
        if (sql.includes("FROM chat_read_receipts"))
          return { rows: read ? [peer, mentioned].map((user_id) => ({ user_id })) : [] };
        throw new Error("Unexpected push query");
      },
    },
    deliveryStore: {
      recordDecision: async (input: unknown) => {
        decisions.push(input);
      },
    },
    publicAppUrl: "https://app.test",
    now: () => new Date(),
    logger: { warn: () => {} },
  } as unknown as TaskMentionNotifierDependencies;
  const notifier = createChatMessageNotifier(deps, async (_deps, input) => {
    delivered.push(input);
  });
  return { notifier, delivered, decisions };
}
test("DM/group message sends one eligible push per peer and mention wins", async () => {
  const { notifier, delivered } = harness();
  await notifier.notifyChatMessage({
    chatId,
    messageId: randomUUID(),
    authorUserId: author,
    mentionedUserIds: [mentioned],
  });
  expect(delivered.map((p) => [p.userId, p.event])).toEqual([
    [peer, "message"],
    [mentioned, "mention"],
  ]);
  expect(delivered.some((p) => p.userId === removed || p.userId === author)).toBe(false);
  expect(delivered[0]?.content(false).route).toBe(`https://app.test/chats/${chatId}`);
  expect(delivered[0]?.content(true).body).toBe("You have a new message.");
});
test("flag off prevents all pushes; acknowledged messages are suppressed in ledger", async () => {
  const off = harness(false);
  await off.notifier.notifyChatMessage({ chatId, messageId: randomUUID(), authorUserId: author, mentionedUserIds: [] });
  expect(off.delivered).toHaveLength(0);
  const read = harness(true, true);
  await read.notifier.notifyChatMessage({
    chatId,
    messageId: randomUUID(),
    authorUserId: author,
    mentionedUserIds: [],
  });
  expect(read.delivered).toHaveLength(0);
  expect(read.decisions).toHaveLength(2);
});

async function summaryHarness(level: "all" | "mentions" = "all", count = "4", authors = "3") {
  let clock = 1000,
    last: Date | null = null;
  const sent: TaskPushToRecipient[] = [];
  const scheduled: (() => Promise<void>)[] = [];
  const deps = {
    pool: {
      query: async (sql: string) => {
        if (sql.includes("AS author_name"))
          return {
            rows: [
              {
                kind: "group_chat",
                parent_task_id: null,
                title: "Group",
                team_id: null,
                feature_flags: { chat_v1: true },
                author_name: "Ana",
                created_at: new Date(clock),
              },
            ],
          };
        if (sql.includes("WITH target AS MATERIALIZED")) return { rows: [{ user_id: peer, is_member: true }] };
        if (sql.includes("level FROM users")) return { rows: [{ user_id: peer, level: "all" }] };
        if (sql.includes("FROM chat_read_receipts")) return { rows: [] };
        if (sql.includes("FROM push_deliveries")) return { rows: last ? [{ user_id: peer, created_at: last }] : [] };
        if (sql.includes("AS level FROM tasks")) return { rows: [{ level }] };
        if (sql.includes("author_count")) {
          expect(sql).toContain("ORDER BY m.created_at DESC,m.id DESC");
          expect(sql).toContain("m.mentioned_user_ids @> ARRAY[$2]::uuid[]");
          return { rows: [{ count, author_count: authors, author_name: "Ana" }] };
        }
        throw Error("Unexpected summary query");
      },
    },
    deliveryStore: { recordDecision: async () => {} },
    publicAppUrl: "https://app.test",
    now: () => new Date(clock),
    schedule: (fn: () => Promise<void>) => {
      scheduled.push(fn);
    },
    logger: { warn: () => {} },
  } as unknown as TaskMentionNotifierDependencies;
  const notifier = createChatMessageNotifier(deps, async (_deps, push) => {
    sent.push(push);
    last = new Date(clock);
  });
  for (let i = 0; i < 5; i++) {
    clock = 1000 + i * 100;
    await notifier.notifyChatMessage({ chatId, messageId: randomUUID(), authorUserId: author, mentionedUserIds: [] });
  }
  expect(sent).toHaveLength(1);
  expect(sent[0]?.content(false).tag).toBe(chatId);
  expect(scheduled).toHaveLength(1);
  clock = 31000;
  await scheduled[0]?.();
  expect(sent).toHaveLength(2);
  expect(sent[1]?.content(true).body).toBe("You have new messages.");
  const summary = sent[1];
  if (!summary) throw Error("Expected summary");
  return summary;
}
test("five accepted messages produce one tagged push then privacy-safe author summary", async () => {
  expect((await summaryHarness()).content(false).body).toBe("Ana and 2 others · 4 new messages");
});
test("Mentions summary uses mention event and singular other and mention copy", async () => {
  const push = await summaryHarness("mentions", "2", "2");
  expect(push.event).toBe("mention");
  expect(push.content(false).body).toBe("Ana and 1 other · 2 new mentions");
  expect((await summaryHarness("mentions", "1", "1")).content(false).body).toBe("Ana · 1 new mention");
});
