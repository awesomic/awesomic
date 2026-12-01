import { expect, test } from "bun:test";
import type { InboxRow } from "@/api/chat-v1-types";
import {
  needsYouHref,
  needsYouLine,
  needsYouProvider,
  needsYouReadsOnOpen,
  needsYouRowsFor,
  needsYouTitle,
} from "./needs-you-model";

const row = {
  type: "question",
  chat: { id: "thread", kind: "thread", parentId: "group", title: "Task" },
  actor: { kind: "agent", provider: "Claude", model: "Opus" },
  count: 2,
  targetId: "q",
  sub: "Question",
  createdAt: "now",
  lastActivityAt: "now",
} satisfies InboxRow;
const person = { kind: "person", id: "u", name: "Daria Designer", avatarUrl: null } as const;

test("needs-you rows deep link full conversation and target", () => {
  expect(needsYouHref(row)).toBe("/chats/group?thread=thread&question=q");
  expect(needsYouHref({ ...row, type: "mention", chat: { id: "dm", kind: "dm", title: "DM" } })).toBe(
    "/chats/dm?message=q",
  );
  expect(needsYouHref({ ...row, type: "unread", chat: { id: "a", kind: "agent", title: "Old" } })).toBe("/tasks/a");
});

test("the headline is the chat as Recents names it", () => {
  expect(needsYouTitle({ ...row, chat: { ...row.chat, parentTitle: "Launch" } })).toBe("Task ↳ #Launch");
  expect(needsYouTitle({ ...row, type: "dm", actor: person, chat: { id: "d", kind: "dm", title: "x" } })).toBe(
    "Daria Designer",
  );
  expect(needsYouTitle({ ...row, chat: { id: "a", kind: "agent", title: "Recap copy" } })).toBe("Recap copy");
});

test("the second line says why, then what was said, without dangling dots or repeats", () => {
  expect(needsYouLine({ ...row, count: 1, actor: { kind: "agent", provider: "claude", model: "" } })).toBe(
    "Claude needs you · 1 question · Question",
  );
  expect(needsYouLine({ ...row, sub: "", actor: { kind: "agent", provider: "agent", model: "" } })).toBe(
    "Agent needs you · 2 questions",
  );
  const group = { id: "g", kind: "group_chat", title: "Launch crew" } as const;
  expect(needsYouLine({ ...row, type: "mention", count: 1, actor: person, chat: group, sub: "Launch crew" })).toBe(
    "Daria Designer mentioned you",
  );
  expect(needsYouLine({ ...row, type: "mention", count: 1, actor: person, chat: group, sub: "Can you check?" })).toBe(
    "Daria Designer mentioned you · Can you check?",
  );
  expect(needsYouLine({ ...row, type: "dm", count: 3, actor: person, sub: "" })).toBe("3 new messages");
  expect(needsYouLine({ ...row, type: "dm", count: 1, actor: person, sub: "Hi" })).toBe("Hi");
  expect(needsYouLine({ ...row, type: "unread", actor: person, chat: group, sub: "Ship it" })).toBe(
    "Daria Designer: Ship it",
  );
  expect(needsYouLine({ ...row, type: "unread", sub: "Done, see the preview" })).toBe("Done, see the preview");
});

test("logo only for known agents; plain unread and assigned rows read on open", () => {
  expect(needsYouProvider(row)).toBe("claude");
  expect(needsYouProvider({ ...row, actor: { kind: "agent", provider: "mystery", model: "" } })).toBeNull();
  expect(needsYouProvider({ ...row, actor: person })).toBeNull();
  expect(needsYouReadsOnOpen({ ...row, type: "unread" })).toBe(true);
  expect(needsYouReadsOnOpen(row)).toBe(false);
});

test("each zone keeps its own rows", () => {
  const agent = { ...row, chat: { id: "a", kind: "agent", title: "Landing hero" } } as InboxRow;
  const dm = { ...row, type: "dm", chat: { id: "d", kind: "dm", title: "" }, actor: person } as InboxRow;
  const group = { ...row, type: "mention", chat: { id: "g", kind: "group_chat", title: "Launch week" } } as InboxRow;
  const all = [agent, dm, group, row];
  expect(needsYouRowsFor(all, "tasks").map((r) => r.chat.id)).toEqual(["a"]);
  expect(needsYouRowsFor(all, "messages").map((r) => r.chat.id)).toEqual(["d", "g", "thread"]);
});
