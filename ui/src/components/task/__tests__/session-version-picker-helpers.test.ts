import { describe, expect, test } from "bun:test";
import type { AgentEventEnvelope } from "../../../api/agent-session";
import { buildVersions, latestVersionNumber } from "../../../test-utils/legacy-session-versions";
import {
  commentMatchesVersion,
  commentVisibleOnVersion,
  formatRelativeShort,
  LEGACY_COMMENT_VERSION,
  pickArtifactAtRange,
} from "../session-version-picker-helpers";

function env(
  seq: number,
  content: AgentEventEnvelope["content"],
  createdAt = "2026-05-24T12:00:00.000Z",
): AgentEventEnvelope {
  return {
    id: `env-${seq}`,
    sessionId: "session-1",
    seq,
    role: content.type === "message" ? content.role : "assistant",
    messageType: content.type,
    content,
    parentId: null,
    subagentId: null,
    createdAt,
  };
}

function user(seq: number, createdAt = "2026-05-24T12:00:00.000Z"): AgentEventEnvelope {
  return env(seq, { type: "message", role: "user", text: `prompt ${seq}` }, createdAt);
}

function file(seq: number, path: string, deletedAt?: string | null): AgentEventEnvelope {
  return env(seq, { type: "file_write", path, size: 100, mimeType: "text/html", deletedAt });
}

describe("session version picker helpers", () => {
  test("returns no versions when there are no user messages", () => {
    expect(buildVersions([file(2, "index.html")])).toEqual([]);
  });

  test("builds a single user-message version with the latest following html artifact", () => {
    expect(buildVersions([user(1), file(2, "draft.txt"), file(3, "index.html"), file(4, "pricing.HTML")])).toEqual([
      {
        index: 0,
        seq: 1,
        createdAt: "2026-05-24T12:00:00.000Z",
        resolvedPath: "pricing.HTML",
      },
    ]);
  });

  test("sorts out-of-order envelopes and scopes artifacts to the next user message", () => {
    const versions = buildVersions([
      file(5, "second.html"),
      user(4, "2026-05-24T12:04:00.000Z"),
      file(2, "first.html"),
      user(1),
    ]);

    expect(versions).toEqual([
      { index: 0, seq: 1, createdAt: "2026-05-24T12:00:00.000Z", resolvedPath: "first.html" },
      { index: 1, seq: 4, createdAt: "2026-05-24T12:04:00.000Z", resolvedPath: "second.html" },
    ]);
  });

  test("ignores deleted files and non-html files when picking artifacts", () => {
    expect(
      pickArtifactAtRange(
        [file(2, "index.html", "2026-05-24T12:01:00.000Z"), file(3, "notes.txt"), file(4, "final.html")],
        1,
        5,
      ),
    ).toBe("final.html");
  });

  test("latestVersionNumber is the count of versions, floored at 1", () => {
    expect(latestVersionNumber([])).toBe(1);
    expect(latestVersionNumber([{ index: 0, seq: 1, createdAt: "", resolvedPath: null }])).toBe(1);
    expect(
      latestVersionNumber([
        { index: 0, seq: 1, createdAt: "", resolvedPath: "a.html" },
        { index: 1, seq: 3, createdAt: "", resolvedPath: "b.html" },
      ]),
    ).toBe(2);
  });

  test("commentMatchesVersion binds a comment to its generation; null is treated as v1", () => {
    expect(commentMatchesVersion(2, 2)).toBe(true);
    expect(commentMatchesVersion(2, 3)).toBe(false);
    expect(commentMatchesVersion(null, 1)).toBe(true);
    expect(commentMatchesVersion(undefined, 1)).toBe(true);
    expect(commentMatchesVersion(null, 2)).toBe(false);
  });

  test("commentMatchesVersion treats the legacy sentinel (0) as visible on every generation", () => {
    expect(commentMatchesVersion(LEGACY_COMMENT_VERSION, 1)).toBe(true);
    expect(commentMatchesVersion(0, 2)).toBe(true);
    expect(commentMatchesVersion(0, 99)).toBe(true);
  });

  test("commentVisibleOnVersion keeps a passage comment on every version and a pin on its own", () => {
    expect(commentVisibleOnVersion({ anchorQuote: "Ship on Friday", artifactVersion: 1 }, 4)).toBe(true);
    expect(commentVisibleOnVersion({ anchorQuote: null, artifactVersion: 1 }, 4)).toBe(false);
    expect(commentVisibleOnVersion({ artifactVersion: 4 }, 4)).toBe(true);
  });

  test("formats short relative time labels and returns blank for invalid dates", () => {
    const now = new Date("2026-05-24T12:00:00.000Z");

    expect(formatRelativeShort("2026-05-24T11:59:30.000Z", now)).toBe("30s ago");
    expect(formatRelativeShort("2026-05-24T11:55:00.000Z", now)).toBe("5m ago");
    expect(formatRelativeShort("2026-05-24T09:00:00.000Z", now)).toBe("3h ago");
    expect(formatRelativeShort("2026-05-22T12:00:00.000Z", now)).toBe("2d ago");
    expect(formatRelativeShort("not-a-date", now)).toBe("");
  });
});
