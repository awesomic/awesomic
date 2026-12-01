import { describe, expect, test } from "bun:test";
import { assignedTaskRowLead } from "../../../lib/assigned-task";
import { tabChatMarks } from "../use-tab-chat";

const base = {
  id: "t1",
  createdAt: "2026-10-01T10:00:00.000Z",
  lastActivityAt: "2026-10-01T10:05:00.000Z",
  contentAt: "2026-10-01T10:05:00.000Z",
  sessionStatus: null,
  status: "review",
} as const;

describe("tabChatMarks", () => {
  test("an agent chat leads with its logo: no person", () => {
    expect(tabChatMarks({ ...base, createdBy: "me" }, undefined, "me").person).toBeNull();
  });

  test("an assigned task leads with the same face its Recents row shows", () => {
    const task = {
      ...base,
      assignedTo: "daria",
      assignee: { id: "daria", name: "Daria K", avatarUrl: "https://a/d.png" },
      createdBy: "me",
      creatorName: "Me",
    };
    const marks = tabChatMarks(task, undefined, "me");
    expect(marks.person).toEqual(assignedTaskRowLead(task, "me"));
    expect(marks.person?.label).toBe("Assigned to Daria K");
    expect(marks.person?.avatarUrl).toBe("https://a/d.png");
  });

  test("reads running from the session or the task status, as the rail does", () => {
    expect(tabChatMarks({ ...base, sessionStatus: "running" }, undefined, null).running).toBe(true);
    expect(tabChatMarks({ ...base, status: "processing" }, undefined, null).running).toBe(true);
    expect(tabChatMarks(base, undefined, null).running).toBe(false);
  });

  test("is unread until the newest message is acknowledged", () => {
    expect(tabChatMarks(base, undefined, null).unread).toBe(true);
    expect(tabChatMarks(base, "2026-10-01T10:00:00.000Z", null).unread).toBe(true);
    expect(tabChatMarks(base, "2026-10-01T10:05:00.000Z", null).unread).toBe(false);
  });
});
