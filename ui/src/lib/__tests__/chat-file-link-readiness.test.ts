import { describe, expect, it } from "bun:test";
import { activeTurnStartSeq, assistantFileLinkReadiness, firstFileWriteSeqByPath } from "../chat-file-link-readiness";

describe("assistantFileLinkReadiness", () => {
  it("keeps the running turn's mention before the exact file_write inert", () => {
    expect(
      assistantFileLinkReadiness({
        messageSeq: 4,
        file: { seq: 5, deletedAt: null },
        activeTurnStartSeq: 3,
      }),
    ).toBe("inert");
  });

  it("makes a finished turn's mention of an existing file clickable even when it preceded the write", () => {
    expect(
      assistantFileLinkReadiness({
        messageSeq: 4,
        file: { seq: 5, deletedAt: null },
        firstWriteSeq: 5,
        activeTurnStartSeq: null,
      }),
    ).toBe("post-write");
  });

  it("keeps a finished reply clickable when only a later rewrite is in the loaded history page", () => {
    // Paginated history: the first write (seq 2) is on an earlier page, so the first
    // loaded write of the path is the rewrite at seq 7 — after the message at seq 6.
    expect(
      assistantFileLinkReadiness({
        messageSeq: 6,
        file: { seq: 9, deletedAt: null },
        firstWriteSeq: 7,
        activeTurnStartSeq: null,
      }),
    ).toBe("post-write");
  });

  it("keeps a finished reply's file link clickable while the next turn rewrites the file", () => {
    expect(
      assistantFileLinkReadiness({
        messageSeq: 6,
        file: { seq: 9, deletedAt: null },
        firstWriteSeq: 7,
        activeTurnStartSeq: 8,
      }),
    ).toBe("post-write");
  });

  it("makes a durable mention after the exact file_write eligible for an authorized probe", () => {
    expect(
      assistantFileLinkReadiness({
        messageSeq: 6,
        file: { seq: 5, deletedAt: null },
        activeTurnStartSeq: null,
      }),
    ).toBe("post-write");
  });

  it("keeps a write -> message -> rewrite link eligible from transcript history", () => {
    const firstWrites = firstFileWriteSeqByPath([
      { seq: 5, content: { type: "file_write", path: "design.md", deletedAt: null } },
      { seq: 6, content: { type: "message" } },
      { seq: 7, content: { type: "file_write", path: "design.md", deletedAt: null } },
    ]);

    expect(
      assistantFileLinkReadiness({
        messageSeq: 6,
        file: { seq: 7, deletedAt: null },
        firstWriteSeq: firstWrites.get("design.md"),
        activeTurnStartSeq: null,
      }),
    ).toBe("post-write");
  });

  it("keeps the running turn's pre-recreate promise inert after delete starts a new live epoch", () => {
    const firstWrites = firstFileWriteSeqByPath([
      { seq: 1, content: { type: "file_write", path: "design.md", deletedAt: null } },
      {
        seq: 2,
        content: { type: "file_write", path: "design.md", deletedAt: "2026-07-27T00:00:00.000Z" },
      },
      { seq: 3, content: { type: "message" } },
      { seq: 4, content: { type: "file_write", path: "design.md", deletedAt: null } },
    ]);

    expect(
      assistantFileLinkReadiness({
        messageSeq: 3,
        file: { seq: 4, deletedAt: null },
        firstWriteSeq: firstWrites.get("design.md"),
        activeTurnStartSeq: 3,
      }),
    ).toBe("inert");
  });

  it("keeps transient streaming mentions inert until the durable message arrives", () => {
    expect(
      assistantFileLinkReadiness({
        messageSeq: null,
        file: { seq: 5, deletedAt: null },
        activeTurnStartSeq: null,
      }),
    ).toBe("inert");
  });

  it("preserves terminal-session probes for unlisted project files without a file_write", () => {
    expect(
      assistantFileLinkReadiness({
        messageSeq: 6,
        file: undefined,
        activeTurnStartSeq: null,
      }),
    ).toBe("probe-only");
  });

  it("does not expose an unlisted prospective path while the turn is active", () => {
    expect(
      assistantFileLinkReadiness({
        messageSeq: 6,
        file: undefined,
        activeTurnStartSeq: 5,
      }),
    ).toBe("inert");
  });

  it("keeps an unlisted path from a finished turn probeable while the next turn runs", () => {
    expect(
      assistantFileLinkReadiness({
        messageSeq: 6,
        file: undefined,
        activeTurnStartSeq: 8,
      }),
    ).toBe("probe-only");
  });
});

describe("activeTurnStartSeq", () => {
  const transcript = [
    { seq: 1, content: { type: "message", role: "user" } },
    { seq: 2, content: { type: "message", role: "assistant" } },
    { seq: 3, content: { type: "lifecycle" } },
    { seq: 4, content: { type: "message", role: "user" } },
    { seq: 5, content: { type: "lifecycle" } },
  ];

  it("starts the running turn at the latest user message", () => {
    expect(activeTurnStartSeq(transcript, false)).toBe(4);
  });

  it("does not let a subagent's prompt split the running turn", () => {
    expect(
      activeTurnStartSeq(
        [...transcript, { seq: 6, subagentId: "sub-1", content: { type: "message", role: "user" } }],
        false,
      ),
    ).toBe(4);
  });

  it("reports no running turn once the session has settled", () => {
    expect(activeTurnStartSeq(transcript, true)).toBeNull();
  });

  it("treats every reply as running when the opening user message is not loaded", () => {
    expect(activeTurnStartSeq([{ seq: 9, content: { type: "message", role: "assistant" } }], false)).toBe(0);
  });

  it("keeps deleted paths inert", () => {
    expect(
      assistantFileLinkReadiness({
        messageSeq: 8,
        file: { seq: 7, deletedAt: "2026-07-27T00:00:00.000Z" },
        activeTurnStartSeq: null,
      }),
    ).toBe("inert");
  });
});
