import { expect, test } from "bun:test";
import type { Msg } from "../../../api/chat-v1-types";
import { feedContinuations, messageActions, messageKey, orderMessages } from "./message-model";

const msg = (id: string, source: Msg["source"]): Msg => ({
  id,
  chatId: "c",
  source,
  author: { kind: "person", id: "owner", name: "Owner", avatarUrl: null },
  body: "hello",
  mentions: [],
  createdAt: "2026-10-28T12:00:00Z",
  editedAt: null,
  deleted: false,
});
test("equal timestamps retain distinct origins and deterministic id order", () => {
  const rows = [
    { origin: "chat" as const, message: msg("same", "person") },
    { origin: "agent" as const, message: msg("same", "agent") },
    { origin: "chat" as const, message: msg("a", "person") },
  ];
  expect(orderMessages(rows).map(messageKey)).toEqual(["agent:same", "chat:a", "chat:same"]);
  expect(rows[0]?.origin).toBe("chat");
});
test("only own person messages edit; group owner may delete another person message", () => {
  expect(messageActions(msg("1", "person"), "owner", false)).toEqual({
    edit: true,
    delete: true,
    reply: true,
    pin: true,
  });
  expect(messageActions(msg("1", "person"), "other", true)).toEqual({
    edit: false,
    delete: true,
    reply: true,
    pin: true,
  });
  expect(messageActions(msg("1", "person"), "other", false)).toEqual({
    edit: false,
    delete: false,
    reply: true,
    pin: true,
  });
  expect(messageActions(msg("1", "agent"), "owner", true)).toEqual({
    edit: false,
    delete: false,
    reply: false,
    pin: false,
  });
  expect(messageActions({ ...msg("1", "person"), deleted: true }, "owner", true)).toEqual({
    edit: false,
    delete: false,
    reply: false,
    pin: false,
  });
});
test("feed groups one person's messages within five minutes, never across a day divider or author", () => {
  const at = (id: string, authorId: string, createdAt: string, source: Msg["source"] = "person") => ({
    origin: "chat" as const,
    message: {
      ...msg(id, source),
      author: { kind: "person" as const, id: authorId, name: authorId, avatarUrl: null },
      createdAt,
    },
  });
  const rows = [
    at("1", "a", "2026-10-28T12:00:00Z"),
    at("2", "a", "2026-10-28T12:04:00Z"),
    at("3", "a", "2026-10-28T12:10:00Z"),
    at("4", "b", "2026-10-28T12:11:00Z"),
    at("5", "b", "2026-10-28T12:12:00Z"),
    at("6", "b", "2026-10-28T12:12:30Z", "system"),
  ];
  expect(feedContinuations(rows, [null, null, null, null, null, null])).toEqual([
    false,
    true,
    false,
    false,
    true,
    false,
  ]);
  expect(feedContinuations(rows.slice(0, 2), [null, "Today"])).toEqual([false, false]);
  const reply = {
    ...rows[1],
    message: {
      ...rows[1].message,
      replyTo: { id: "1", authorName: "a", excerpt: "hello", deleted: false, editedAt: null },
    },
  } as (typeof rows)[number];
  expect(feedContinuations([rows[0], reply] as typeof rows, [null, null])).toEqual([false, false]);
});
