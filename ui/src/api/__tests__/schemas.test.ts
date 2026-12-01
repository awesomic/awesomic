/**
 * Valibot schema tests — validates shape + every nested enum field (§4 #16).
 * Each core type gets valid + invalid cases; invalid cases assert the exact
 * failure mode so future relaxations don't silently pass malformed data.
 *
 * Fixture keys are camelCase — schemas validate the post-`snakeToCamel` shape
 * (api/client.ts converts wire payloads before validation, per AGENTS.md § Conditional gotchas).
 */

import { describe, expect, it } from "bun:test";
import * as v from "valibot";
import { CommentSchema, RunSchema, SiteManifestSchema, TaskListSchema, TaskSchema } from "../schemas";

function ok<T extends v.BaseSchema<unknown, unknown, v.BaseIssue<unknown>>>(schema: T, data: unknown): void {
  const r = v.safeParse(schema, data);
  if (!r.success) {
    throw new Error(`expected valid, got issues: ${JSON.stringify(r.issues, null, 2)}`);
  }
}

function fail<T extends v.BaseSchema<unknown, unknown, v.BaseIssue<unknown>>>(schema: T, data: unknown): void {
  const r = v.safeParse(schema, data);
  expect(r.success).toBe(false);
}

describe("RunSchema", () => {
  const validRun = {
    id: "r1",
    taskId: "t1",
    status: "running" as const,
    sessionId: "s1",
    startedAt: null,
    endedAt: null,
    error: null,
    parentRunId: null,
    revisionFeedback: null,
  };

  it("accepts a valid Run", () => ok(RunSchema, validRun));

  it("rejects unknown status enum value", () => {
    fail(RunSchema, { ...validRun, status: "pending" });
  });

  it("rejects missing required field", () => {
    const { sessionId, ...bad } = validRun;
    void sessionId;
    fail(RunSchema, bad);
  });

  it("rejects wrong type (string in place of null)", () => {
    fail(RunSchema, { ...validRun, startedAt: 12345 });
  });
});

describe("TaskSchema + TaskListSchema", () => {
  const validTask = {
    id: "t1",
    title: "My task",
    brief: "Build a landing page",
    status: "running" as const,
    createdAt: "2026-04-21T00:00:00Z",
    updatedAt: "2026-04-21T00:00:00Z",
  };

  it("accepts minimal task", () => ok(TaskSchema, validTask));

  it("accepts the preview fields after API case conversion", () => {
    ok(TaskSchema, {
      ...validTask,
      thumbnailUrl: "/artifacts/task-previews/t1.jpg",
      previewCapturedAt: "2026-07-31T12:00:00.000Z",
      previewStatus: "ready",
      previewSource: "collage",
      previewContentKinds: ["presentation", "image"],
      lastGoodThumbnailUrl: "/artifacts/task-previews/t1.jpg",
    });
  });

  it("accepts an agentic task with v2 agent session metadata", () => {
    ok(TaskSchema, {
      ...validTask,
      latestRun: null,
      agentSession: {
        id: "session-1",
        status: "running",
        provider: "codex",
        updatedAt: "2026-04-21T00:05:00Z",
        lastMessageAt: null,
      },
    });
  });

  it("accepts a task whose agent session ran on the cursor provider", () => {
    // Regression: prod 2026-07-24 — the first cursor session made Valibot
    // reject the whole /tasks response, blanking Recents for the entire team.
    ok(TaskSchema, {
      ...validTask,
      agentSession: {
        id: "session-2",
        status: "idle",
        provider: "cursor",
        updatedAt: "2026-07-24T17:00:00Z",
        lastMessageAt: null,
      },
    });
  });

  it("accepts task with optional latestRun", () => {
    ok(TaskSchema, {
      ...validTask,
      latestRun: {
        id: "r1",
        status: "completed",
        startedAt: null,
        endedAt: "2026-04-21T01:00:00Z",
        parentRunId: null,
        revisionFeedback: null,
      },
    });
  });

  it("rejects invalid TaskStatus", () => {
    fail(TaskSchema, { ...validTask, status: "weird" });
  });

  it("accepts TaskListSchema wrapper", () => {
    ok(TaskListSchema, { tasks: [validTask] });
  });

  it("rejects TaskListSchema with malformed inner task", () => {
    fail(TaskListSchema, { tasks: [{ ...validTask, status: "weird" }] });
  });

  it("keeps preview backfill scheduling metadata optional for older responses", () => {
    ok(TaskListSchema, { tasks: [validTask], previewBackfillScheduled: 12 });
  });
});

describe("SiteManifestSchema", () => {
  const validManifest = {
    runId: "r1",
    phase: "ui_design",
    pages: [{ slug: "index", title: "Home", path: "ui_design/index.html", status: "ready" as const }],
  };

  it("accepts minimal landing-page manifest", () => ok(SiteManifestSchema, validManifest));

  it("accepts presentations manifest with slides", () => {
    ok(SiteManifestSchema, {
      ...validManifest,
      artifactType: "presentation",
      aspectRatio: "16:9",
      slides: [
        { index: 1, title: "Title slide", path: "slide_01/index.html", status: "ready" },
        { index: 2, title: "Next", path: "", status: "pending" },
      ],
      expectedSlideCount: 2,
    });
  });

  it("rejects manifest with invalid page status", () => {
    fail(SiteManifestSchema, {
      ...validManifest,
      pages: [{ ...validManifest.pages[0], status: "loading" }],
    });
  });

  it("rejects manifest with invalid aspectRatio", () => {
    fail(SiteManifestSchema, { ...validManifest, aspectRatio: "4:3" });
  });
});

describe("CommentSchema", () => {
  const validComment = {
    id: "c1",
    runId: "r1",
    stepId: "s1",
    text: "fix this",
    status: "open" as const,
    nodeId: null,
    x: 100,
    y: 200,
    viewport: "desktop" as const,
    artifactVersion: 1,
    author: "alex",
    authorDetachedReason: null,
    createdAt: "2026-04-21T00:00:00Z",
    updatedAt: "2026-04-21T00:00:00Z",
    targetArtifactRunId: null,
    targetArtifactPhase: null,
  };

  it("accepts valid comment", () => ok(CommentSchema, validComment));

  it("rejects invalid comment status", () => {
    fail(CommentSchema, { ...validComment, status: "closed" });
  });

  it("rejects invalid viewport", () => {
    fail(CommentSchema, { ...validComment, viewport: "watch" });
  });

  it("keeps the passage a Markdown comment quotes", () => {
    const quoted = { ...validComment, x: null, y: null, anchorQuote: "Ship", anchorPrefix: "", anchorSuffix: " on" };
    const parsed = v.parse(CommentSchema, quoted);
    expect(parsed).toMatchObject({ anchorQuote: "Ship", anchorPrefix: "", anchorSuffix: " on" });
  });
});
