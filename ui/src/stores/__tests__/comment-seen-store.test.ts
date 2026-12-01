import { beforeEach, describe, expect, it } from "bun:test";
import type { Comment } from "../../api/types";
import { buildCommentChatSets, hasUnseenComments, useCommentSeenStore } from "../comment-seen-store";

function comment(overrides: Partial<Comment>): Comment {
  return {
    id: "c1",
    runId: null,
    stepId: "step",
    text: "hi",
    status: "open",
    nodeId: null,
    x: 10,
    y: 10,
    viewport: "desktop",
    artifactVersion: 1,
    author: "Other",
    authorId: "other-user",
    parentCommentId: null,
    createdAt: "2026-06-16T10:00:00.000Z",
    updatedAt: "2026-06-16T10:00:00.000Z",
    targetArtifactRunId: null,
    targetArtifactPhase: null,
    ...overrides,
  };
}

const ME = "me-id";
const MY_NAME = "Me";

describe("hasUnseenComments", () => {
  it("is false when there are no comments", () => {
    expect(hasUnseenComments([], ME, MY_NAME, "2026-06-16T09:00:00.000Z")).toBe(false);
  });

  it("ignores the current user's own comments (by id)", () => {
    const list = [comment({ authorId: ME, author: "Me", createdAt: "2026-06-16T12:00:00.000Z" })];
    expect(hasUnseenComments(list, ME, MY_NAME, "2026-06-16T09:00:00.000Z")).toBe(false);
  });

  it("ignores own comments by name when authorId is missing (legacy)", () => {
    const list = [comment({ authorId: null, author: MY_NAME, createdAt: "2026-06-16T12:00:00.000Z" })];
    expect(hasUnseenComments(list, ME, MY_NAME, "2026-06-16T09:00:00.000Z")).toBe(false);
  });

  it("is true when another user commented after the last seen time", () => {
    const list = [comment({ createdAt: "2026-06-16T12:00:00.000Z" })];
    expect(hasUnseenComments(list, ME, MY_NAME, "2026-06-16T09:00:00.000Z")).toBe(true);
  });

  it("is false when the other user's comment predates the last seen time", () => {
    const list = [comment({ createdAt: "2026-06-16T08:00:00.000Z" })];
    expect(hasUnseenComments(list, ME, MY_NAME, "2026-06-16T09:00:00.000Z")).toBe(false);
  });

  it("is true when never seen and others have commented", () => {
    const list = [comment({ createdAt: "2026-06-16T08:00:00.000Z" })];
    expect(hasUnseenComments(list, ME, MY_NAME, undefined)).toBe(true);
  });

  it("counts replies from others too, not just root comments", () => {
    const list = [comment({ parentCommentId: "root-1", createdAt: "2026-06-16T12:00:00.000Z" })];
    expect(hasUnseenComments(list, ME, MY_NAME, "2026-06-16T09:00:00.000Z")).toBe(true);
  });
});

describe("buildCommentChatSets", () => {
  it("excludes own comments and keeps only others'", () => {
    const list = [
      comment({ id: "a", authorId: ME, author: "Me", createdAt: "2026-06-16T12:00:00.000Z" }),
      comment({ id: "b", authorId: "u1", author: "Ivan", artifactVersion: 1, createdAt: "2026-06-16T08:00:00.000Z" }),
    ];
    const sets = buildCommentChatSets(list, ME, MY_NAME, "2026-06-16T09:00:00.000Z");
    expect(sets).toHaveLength(1);
    expect(sets[0]).toMatchObject({ version: 1, count: 1, firstCommentId: "b" });
  });

  it("splits a version's comments into separate sets across a time gap", () => {
    const list = [
      comment({ id: "a", authorId: "u1", author: "Ivan", artifactVersion: 2, createdAt: "2026-06-16T10:00:00.000Z" }),
      comment({ id: "b", authorId: "u1", author: "Ivan", artifactVersion: 2, createdAt: "2026-06-16T10:30:00.000Z" }),
      // 3h later → a new burst
      comment({ id: "c", authorId: "u1", author: "Ivan", artifactVersion: 2, createdAt: "2026-06-16T13:30:00.000Z" }),
    ];
    const sets = buildCommentChatSets(list, ME, MY_NAME, undefined);
    expect(sets).toHaveLength(2);
    expect(sets.map((s) => s.count)).toEqual([2, 1]);
    expect(sets.map((s) => s.firstCommentId)).toEqual(["a", "c"]);
  });

  it("keeps comments on different versions in different sets", () => {
    const list = [
      comment({ id: "a", authorId: "u1", author: "Ivan", artifactVersion: 1, createdAt: "2026-06-16T10:00:00.000Z" }),
      comment({ id: "b", authorId: "u1", author: "Ivan", artifactVersion: 2, createdAt: "2026-06-16T10:05:00.000Z" }),
    ];
    const sets = buildCommentChatSets(list, ME, MY_NAME, undefined);
    expect(sets).toHaveLength(2);
    expect(new Set(sets.map((s) => s.version))).toEqual(new Set([1, 2]));
  });

  it("combines multiple authors within one burst into stacked avatars", () => {
    const list = [
      comment({ id: "a", authorId: "u1", author: "Ivan", artifactVersion: 1, createdAt: "2026-06-16T10:00:00.000Z" }),
      comment({ id: "b", authorId: "u2", author: "Olena", artifactVersion: 1, createdAt: "2026-06-16T10:10:00.000Z" }),
    ];
    const sets = buildCommentChatSets(list, ME, MY_NAME, "2026-06-16T09:00:00.000Z");
    expect(sets).toHaveLength(1);
    expect(sets[0]?.authors.map((a) => a.name)).toEqual(["Ivan", "Olena"]);
    expect(sets[0]?.count).toBe(2);
    expect(sets[0]?.hasUnseen).toBe(true);
  });

  it("collapses a detached author to the identity-safe Former teammate marker", () => {
    const sets = buildCommentChatSets(
      [
        comment({
          id: "detached",
          authorId: null,
          author: "Former teammate",
          authorDetachedReason: "account_deleted",
        }),
      ],
      ME,
      MY_NAME,
      undefined,
    );

    expect(sets[0]?.authors).toEqual([{ key: "former-teammate", name: "Former teammate", detached: true }]);
    expect(JSON.stringify(sets)).not.toContain("other-user");
  });

  it("flags a set as seen when all its comments predate the last seen time", () => {
    const list = [
      comment({ id: "a", authorId: "u1", author: "Ivan", artifactVersion: 1, createdAt: "2026-06-16T08:00:00.000Z" }),
    ];
    const sets = buildCommentChatSets(list, ME, MY_NAME, "2026-06-16T09:00:00.000Z");
    expect(sets).toHaveLength(1);
    expect(sets[0]?.hasUnseen).toBe(false);
  });

  it("orders sets chronologically by latest comment", () => {
    const list = [
      comment({ id: "a", authorId: "u1", author: "Ivan", artifactVersion: 2, createdAt: "2026-06-16T12:00:00.000Z" }),
      comment({ id: "b", authorId: "u2", author: "Olena", artifactVersion: 1, createdAt: "2026-06-16T10:00:00.000Z" }),
    ];
    const sets = buildCommentChatSets(list, ME, MY_NAME, undefined);
    expect(sets.map((s) => s.firstCommentId)).toEqual(["b", "a"]);
  });
});

describe("ensureSeenBaseline", () => {
  beforeEach(() => {
    useCommentSeenStore.setState({ seenAt: {} });
  });

  it("seeds a baseline when the task has never been seen", () => {
    const before = Date.now();
    useCommentSeenStore.getState().ensureSeenBaseline("task-1");
    const seen = useCommentSeenStore.getState().seenAt["task-1"];
    expect(seen).toBeDefined();
    expect(Date.parse(seen as string)).toBeGreaterThanOrEqual(before);
  });

  it("uses an explicit iso when given", () => {
    useCommentSeenStore.getState().ensureSeenBaseline("task-1", "2026-06-16T09:00:00.000Z");
    expect(useCommentSeenStore.getState().seenAt["task-1"]).toBe("2026-06-16T09:00:00.000Z");
  });

  it("does not overwrite an existing seen time", () => {
    useCommentSeenStore.getState().markSeen("task-1", "2026-06-16T12:00:00.000Z");
    useCommentSeenStore.getState().ensureSeenBaseline("task-1", "2026-06-16T09:00:00.000Z");
    expect(useCommentSeenStore.getState().seenAt["task-1"]).toBe("2026-06-16T12:00:00.000Z");
  });
});
