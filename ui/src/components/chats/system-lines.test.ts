import { expect, test } from "bun:test";
import type { Msg } from "../../api/chat-v1-types";
import { mergeSystemLines } from "./system-lines";

const joined = (id: string, time: string, name: string): Msg => ({
  id,
  chatId: "chat",
  source: "system",
  author: null,
  body: `${name} joined`,
  mentions: [],
  createdAt: time,
  editedAt: null,
  deleted: false,
  system: { event: "joined", userIds: [id], invitedBy: "Ana" },
});
test("joins merge only within ten minutes and same inviter", () => {
  const rows = mergeSystemLines([
    joined("a", "2026-10-28T10:00:00Z", "Lena"),
    joined("b", "2026-10-28T10:09:00Z", "Joe"),
    joined("c", "2026-10-28T10:20:00Z", "Ann"),
  ]);
  expect(rows).toHaveLength(2);
  expect(rows[0]?.system?.userIds).toEqual(["a", "b"]);
  expect(rows[0]?.body).toContain("1 other");
});
test("normal messages interrupt system join batches", () => {
  const a = joined("a", "2026-10-28T10:00:00Z", "Lena");
  expect(
    mergeSystemLines([a, { ...a, id: "message", source: "person" }, joined("b", "2026-10-28T10:01:00Z", "Joe")]),
  ).toHaveLength(3);
});
