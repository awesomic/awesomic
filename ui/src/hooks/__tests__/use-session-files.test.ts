import { describe, expect, test } from "bun:test";
import type { TaskConversationItem } from "../../api/task-conversation";
import type { FileWriteEntry } from "../../stores/chat-session-store";
import { mergeSessionFiles } from "../use-session-files";

const SESSION_ID = "session-a";

describe("mergeSessionFiles", () => {
  test("adds the active session's loaded files and lets the newer seq win per path", () => {
    const live = new Map<string, FileWriteEntry>([
      ["site/index.html", entry("site/index.html", 40)],
      ["site/new.css", entry("site/new.css", 41)],
    ]);
    const items = [
      fileItem("site/index.html", 12, SESSION_ID),
      fileItem("site/old.png", 13, SESSION_ID, "2026-10-23T12:00:00.000Z"),
      fileItem("site/new.css", 50, SESSION_ID),
      fileItem("other/session.html", 14, "session-b"),
    ];

    const merged = mergeSessionFiles(items, SESSION_ID, live);

    expect([...merged.values()].sort((left, right) => left.seq - right.seq)).toEqual([
      entry("site/old.png", 13, "2026-10-23T12:00:00.000Z"),
      entry("site/index.html", 40),
      entry("site/new.css", 50),
    ]);
  });

  test("returns the live map itself when loaded rows add nothing", () => {
    const live = new Map<string, FileWriteEntry>([["site/index.html", entry("site/index.html", 40)]]);

    expect(mergeSessionFiles([fileItem("site/index.html", 12, SESSION_ID)], SESSION_ID, live)).toBe(live);
    expect(mergeSessionFiles(undefined, SESSION_ID, live)).toBe(live);
    expect(mergeSessionFiles([fileItem("site/a.html", 1, SESSION_ID)], null, live)).toBe(live);
  });
});

function entry(path: string, seq: number, deletedAt: string | null = null): FileWriteEntry {
  return { path, size: 100, mimeType: "text/html", deletedAt, seq };
}

function fileItem(path: string, seq: number, sessionId: string, deletedAt: string | null = null): TaskConversationItem {
  return {
    id: `file-${seq}`,
    epochIndex: 1,
    seq,
    createdAt: "2026-10-23T12:00:00.000Z",
    type: "file",
    sourceSessionId: sessionId,
    path,
    size: 100,
    mimeType: "text/html",
    deletedAt,
  };
}
