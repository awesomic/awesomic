import { afterEach, expect, mock, test } from "bun:test";
import type { Row } from "@/api/chat-v1-types";
import { useInboxReadStore } from "@/stores/inbox-read-store";
import { markPeopleRowRead } from "./chat-row-actions";

const original = useInboxReadStore.getState();
afterEach(() =>
  useInboxReadStore.setState({ markReadEverywhere: original.markReadEverywhere, markAllRead: original.markAllRead }),
);

const row = (extra: Partial<Row> = {}): Row => ({
  id: "g",
  kind: "group_chat",
  title: "g",
  project: null,
  parent: null,
  state: null,
  unread: true,
  unreadCount: 1,
  lastActivityAt: "2026-01-05T00:00:00Z",
  preview: { authorName: "", text: "" },
  task: null,
  muted: false,
  pinned: false,
  ...extra,
});

test("a plain chat is read with one receipt at its own activity", async () => {
  const one = mock(() => Promise.resolve());
  const batch = mock(() => Promise.resolve());
  useInboxReadStore.setState({ markReadEverywhere: one, markAllRead: batch });
  await markPeopleRowRead(row());
  expect(one).toHaveBeenCalledWith("g", "2026-01-05T00:00:00Z");
  expect(batch).not.toHaveBeenCalled();
});

test("a group with unread folded threads reads them all in one batch, each at its own time", async () => {
  const one = mock(() => Promise.resolve());
  const batch = mock(() => Promise.resolve());
  useInboxReadStore.setState({ markReadEverywhere: one, markAllRead: batch });
  await markPeopleRowRead(
    row({
      lastActivityAt: "2026-01-05T00:00:00Z",
      folded: {
        ownLastActivityAt: "2026-01-01T00:00:00Z",
        unreadThreads: [
          { id: "t1", lastActivityAt: "2026-01-05T00:00:00Z" },
          { id: "t2", lastActivityAt: "2026-01-04T00:00:00Z" },
        ],
      },
    }),
  );
  expect(batch).toHaveBeenCalledTimes(1);
  expect(batch).toHaveBeenCalledWith(
    [
      { id: "g", activityAt: "2026-01-01T00:00:00Z" },
      { id: "t1", activityAt: "2026-01-05T00:00:00Z" },
      { id: "t2", activityAt: "2026-01-04T00:00:00Z" },
    ],
    // Forced: the sidebar says unread, so a receipt this device already holds is written again.
    { force: true },
  );
  expect(one).not.toHaveBeenCalled();
});

test("a folded group with nothing unread in its threads reads at its own time, not the thread's", async () => {
  const one = mock(() => Promise.resolve());
  useInboxReadStore.setState({ markReadEverywhere: one });
  await markPeopleRowRead(
    row({
      lastActivityAt: "2026-01-05T00:00:00Z",
      folded: { ownLastActivityAt: "2026-01-01T00:00:00Z", unreadThreads: [] },
    }),
  );
  expect(one).toHaveBeenCalledWith("g", "2026-01-01T00:00:00Z");
});
