import { expect, test } from "bun:test";
import type { Row } from "@/api/chat-v1-types";
import { knownChatFromRow, knownChatHeading } from "./ChatLoadingFrame";

const row = (over: Partial<Row>): Row => ({
  id: "c1",
  kind: "dm",
  title: "Daria Designer",
  project: null,
  parent: null,
  state: null,
  unread: false,
  unreadCount: 0,
  lastActivityAt: "2026-11-18T10:00:00.000Z",
  preview: { authorName: "Daria Designer", text: "Hi" },
  task: null,
  muted: false,
  pinned: false,
  ...over,
});

test("a DM in the sidebar gives the person's name and avatar, headed as the loaded chat heads it", () => {
  const known = knownChatFromRow(row({ peer: { id: "p1", name: "Daria D.", avatarUrl: "https://x/a.png" } }));
  expect(known).toEqual({ kind: "dm", name: "Daria D.", avatarUrl: "https://x/a.png" });
  expect(known && knownChatHeading(known)).toBe("Daria D.");
});

test("a DM row without its peer falls back to the row's title", () => {
  expect(knownChatFromRow(row({}))).toEqual({ kind: "dm", name: "Daria Designer", avatarUrl: null });
});

test("a group gives its title with the # the loaded header uses, and its head count when the list has it", () => {
  const known = knownChatFromRow(row({ kind: "group_chat", title: "Launch crew", memberCount: 4 }));
  expect(known).toEqual({ kind: "group", title: "Launch crew", memberCount: 4 });
  expect(known && knownChatHeading(known)).toBe("# Launch crew");
  expect(knownChatFromRow(row({ kind: "group_chat", title: "Launch crew" }))).toMatchObject({ memberCount: null });
});

test("threads, agent chats and chats missing from the list stay unknown, so the header shows placeholders", () => {
  expect(knownChatFromRow(row({ kind: "thread" }))).toBeNull();
  expect(knownChatFromRow(row({ kind: "agent" }))).toBeNull();
  expect(knownChatFromRow(undefined)).toBeNull();
});
