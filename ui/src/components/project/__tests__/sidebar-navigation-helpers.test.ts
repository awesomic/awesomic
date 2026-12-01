import { describe, expect, test } from "bun:test";
import type { SidebarNavigationChat, SidebarNavigationProject } from "../../../api/sidebar-navigation";
import {
  countRecentsUnread,
  formatUnreadCount,
  SIDEBAR_RECENT_CHAT_LIMIT,
  selectInitialSidebarChats,
  selectRecentRailTasks,
  selectVisibleExpandedProjectIds,
  sortSidebarChatsByPriority,
} from "../sidebar-navigation-helpers";

const NOW = Date.parse("2026-07-27T12:00:00.000Z");

function chat(index: number): SidebarNavigationChat {
  return {
    id: `${String(index).padStart(8, "0")}-0000-4000-8000-000000000001`,
    projectId: "99999999-9999-4999-8999-999999999999",
    title: `Chat ${index}`,
    status: "completed",
    activityAt: new Date(NOW - index * 60_000).toISOString(),
    provider: null,
    sessionStatus: null,
  };
}

function project(index: number): SidebarNavigationProject {
  return {
    id: `${String(index).padStart(8, "0")}-0000-4000-8000-000000000002`,
    name: `Project ${index}`,
    isFavorite: false,
    activityAt: new Date(NOW - index * 60_000).toISOString(),
    hasRunningActivity: false,
    chats: [],
    chatsNextCursor: null,
    chatsHasMore: false,
  };
}

describe("sidebar navigation helpers", () => {
  test("selects five newest + up to five unread + active within eleven rows, floating unread to the top", () => {
    const candidates = Array.from({ length: 20 }, (_, index) => chat(index + 1));
    const readAt = Object.fromEntries(
      [...candidates.slice(0, 5), ...candidates.slice(10)].map((candidate) => [candidate.id, candidate.activityAt]),
    );

    const selected = selectInitialSidebarChats(candidates, readAt, candidates[10]?.id ?? null);

    // Chats 6-10 are unread → float above the read chats (1-5, 11); each tier stays newest-first.
    expect(selected.map((candidate) => candidate.title)).toEqual([
      "Chat 6",
      "Chat 7",
      "Chat 8",
      "Chat 9",
      "Chat 10",
      "Chat 1",
      "Chat 2",
      "Chat 3",
      "Chat 4",
      "Chat 5",
      "Chat 11",
    ]);
    expect(selected).toHaveLength(11);
  });

  test("sortSidebarChatsByPriority floats running first, then unread, then newest-first", () => {
    const runningOldest = { ...chat(3), sessionStatus: "running" as const };
    const unreadMiddle = chat(2);
    const readNewest = chat(1);
    const readAt = { [readNewest.id]: readNewest.activityAt };

    const ordered = sortSidebarChatsByPriority([readNewest, unreadMiddle, runningOldest], readAt);

    // Running wins over recency; unread beats read; read (newest) sinks to the bottom.
    expect(ordered.map((c) => c.title)).toEqual(["Chat 3", "Chat 2", "Chat 1"]);
  });

  test("a reset or malformed receipt map fails open without widening beyond the hard cap", () => {
    const candidates = Array.from({ length: 20 }, (_, index) => chat(index + 1));

    expect(selectInitialSidebarChats(candidates, {}, candidates[19]?.id ?? null)).toHaveLength(11);
    expect(selectInitialSidebarChats(candidates, null, candidates[19]?.id ?? null)).toHaveLength(11);
  });

  test("keeps an authorized active replacement from positions 21 or 100 without exceeding eleven", () => {
    for (const activePosition of [21, 100]) {
      const ordinary = Array.from({ length: 19 }, (_, index) => chat(index + 1));
      const active = { ...chat(activePosition), title: `Active ${activePosition}` };
      const candidates = [...ordinary, active];
      const readAt = Object.fromEntries(candidates.map((candidate) => [candidate.id, candidate.activityAt]));

      const selected = selectInitialSidebarChats(candidates, readAt, active.id);

      expect(selected.some((candidate) => candidate.id === active.id)).toBe(true);
      expect(selected.length).toBeLessThanOrEqual(11);
    }
  });

  test("requests chats only for visible expanded projects and caps the request at five", () => {
    const visible = Array.from({ length: 10 }, (_, index) => project(index + 1));
    const stored = [
      visible[7]?.id,
      visible[0]?.id,
      visible[1]?.id,
      visible[2]?.id,
      visible[3]?.id,
      visible[4]?.id,
      "77777777-7777-4777-8777-777777777777",
    ].filter((id): id is string => Boolean(id));

    expect(selectVisibleExpandedProjectIds(visible, stored)).toEqual(
      visible.slice(0, 5).map((candidate) => candidate.id),
    );
  });

  test("keeps the active expanded project inside the five-project request cap", () => {
    const visible = Array.from({ length: 10 }, (_, index) => project(index + 1));
    const stored = visible.map((candidate) => candidate.id);
    const activeProjectId = visible[7]?.id ?? null;

    expect(selectVisibleExpandedProjectIds(visible, stored, activeProjectId)).toEqual([
      activeProjectId,
      ...visible.slice(0, 4).map((candidate) => candidate.id),
    ]);
  });
});

describe("selectRecentRailTasks", () => {
  const task = (
    id: string,
    minutesAgo: number,
    extra: {
      lastActivityAt?: string | null;
      createdBy?: string | null;
      assignedTo?: string | null;
      assignee?: { id: string } | null;
      notificationFollowing?: boolean;
    } = {},
  ) => ({
    id,
    createdAt: new Date(NOW - minutesAgo * 60_000).toISOString(),
    ...extra,
  });

  test("orders newest-first by lastActivityAt with createdAt fallback, dropping archived", () => {
    const tasks = [
      task("a", 30, { createdBy: "me" }),
      task("b", 5, { lastActivityAt: new Date(NOW - 30_000).toISOString(), createdBy: "me" }),
      task("c", 2, { createdBy: "me" }),
      task("archived", 0, { createdBy: "me" }),
    ];
    const result = selectRecentRailTasks(tasks, new Set(["archived"]), "me");
    expect(result.map((t) => t.id)).toEqual(["b", "c", "a"]);
  });

  test("keeps a teammate's chat the user follows (tagged in it), but not an unfollowed one", () => {
    const tasks = [
      task("mine", 5, { createdBy: "me", notificationFollowing: false }),
      task("tagged-me", 3, { createdBy: "someone-else", notificationFollowing: true }),
      task("theirs", 2, { createdBy: "someone-else", notificationFollowing: false }),
      task("stale-row", 1, { createdBy: "someone-else" }),
    ];
    expect(selectRecentRailTasks(tasks, new Set(), "me").map((t) => t.id)).toEqual(["tagged-me", "mine"]);
    expect(selectRecentRailTasks(tasks, new Set(), null)).toHaveLength(0);
  });

  test("keeps only the current user's own chats, and fails closed with no user", () => {
    const tasks = [
      task("mine-1", 5, { createdBy: "me" }),
      task("theirs", 3, { createdBy: "someone-else" }),
      task("mine-2", 1, { createdBy: "me" }),
    ];
    expect(selectRecentRailTasks(tasks, new Set(), "me").map((t) => t.id)).toEqual(["mine-2", "mine-1"]);
    // null user id (auth not resolved yet) shows nothing rather than leaking teammates' tasks
    expect(selectRecentRailTasks(tasks, new Set(), null)).toHaveLength(0);
  });

  test("keeps a task assigned to the current user, whoever created it", () => {
    const tasks = [
      task("assigned", 4, { createdBy: "someone-else", assignedTo: "me" }),
      task("assigned-row", 2, { createdBy: "someone-else", assignee: { id: "me" } }),
      task("assigned-elsewhere", 1, { createdBy: "someone-else", assignee: { id: "third" } }),
    ];
    expect(selectRecentRailTasks(tasks, new Set(), "me").map((t) => t.id)).toEqual(["assigned-row", "assigned"]);
  });

  test("caps the list at the requested limit", () => {
    const tasks = Array.from({ length: 20 }, (_, i) => task(`t${i}`, i, { createdBy: "me" }));
    expect(selectRecentRailTasks(tasks, new Set(), "me", 12)).toHaveLength(12);
    expect(selectRecentRailTasks(tasks, new Set(), "me", 0)).toHaveLength(0);
  });
});

describe("countRecentsUnread", () => {
  const at = (minutesAgo: number) => new Date(NOW - minutesAgo * 60_000).toISOString();
  const tasks = [
    { id: "mine-unread", createdAt: at(10), contentAt: at(1), createdBy: "me", notificationFollowing: true },
    { id: "mine-read", createdAt: at(10), contentAt: at(5), createdBy: "me", notificationFollowing: true },
    { id: "tagged", createdAt: at(10), contentAt: at(2), createdBy: "them", notificationFollowing: true },
    { id: "theirs", createdAt: at(10), contentAt: at(2), createdBy: "them", notificationFollowing: false },
    { id: "open", createdAt: at(10), contentAt: at(1), createdBy: "me", notificationFollowing: true },
    { id: "archiving", createdAt: at(10), contentAt: at(1), createdBy: "me", notificationFollowing: true },
  ];
  const readAt = { "mine-read": at(4), "mine-unread": at(9), tagged: at(9), open: at(9), archiving: at(9) };

  test("counts unread own and followed chats, skipping the open chat and hidden rows", () => {
    expect(countRecentsUnread(tasks, new Set(["archiving"]), "me", readAt, "open")).toBe(2);
  });

  // The dot marks these unread, so the header number must include them too.
  test("counts an own unread chat that has no follower row, matching its dot", () => {
    const legacy = [
      { id: "legacy", createdAt: at(10), contentAt: at(1), createdBy: "me", notificationFollowing: false },
    ];
    expect(countRecentsUnread(legacy, new Set(), "me", {}, null)).toBe(1);
  });

  test("counts only the rail's rows, so an unread chat past the limit adds no number without a dot", () => {
    const many = Array.from({ length: SIDEBAR_RECENT_CHAT_LIMIT }, (_, index) => ({
      id: `read-${index}`,
      createdAt: at(index + 1),
      contentAt: at(index + 1),
      createdBy: "me",
    }));
    const oldestUnread = { id: "old-unread", createdAt: at(500), contentAt: at(500), createdBy: "me" };
    const readAll = Object.fromEntries(many.map((task) => [task.id, at(0)]));
    expect(countRecentsUnread([...many, oldestUnread], new Set(), "me", readAll, null)).toBe(0);
  });

  test("counts nothing without a signed-in user", () => {
    expect(countRecentsUnread(tasks, new Set(), null, readAt, null)).toBe(0);
  });
});

describe("formatUnreadCount", () => {
  test("hides zero, shows the number, caps at 99+", () => {
    expect(formatUnreadCount(0)).toBeNull();
    expect(formatUnreadCount(7)).toBe("7");
    expect(formatUnreadCount(99)).toBe("99");
    expect(formatUnreadCount(100)).toBe("99+");
  });
});
