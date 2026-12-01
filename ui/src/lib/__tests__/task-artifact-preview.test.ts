import { describe, expect, it } from "bun:test";
import { DEFAULT_FALLBACK_PHASE } from "../phases";
import {
  buildTaskArtifactPreview,
  groupTaskArtifactPreviewsByProject,
  resolveTaskArtifactPreviewUrl,
  selectPrimaryTaskArtifactPreview,
  TASK_PREVIEW_LIVE_IFRAME_MAX_AGE_MS,
} from "../task-artifact-preview";

const baseTask = {
  id: "task-1",
  title: "Landing page",
  brief: "Make a landing page",
  runId: "run-root",
  artifactRunId: "run-artifact",
  artifactPhase: "polish",
  agentSessionId: null,
  projectId: "project-1",
  createdAt: "2026-04-20T10:00:00.000Z",
  lastActivityAt: "2026-04-21T10:00:00.000Z",
};

describe("resolveTaskArtifactPreviewUrl", () => {
  it("uses the artifact run and phase when present", () => {
    expect(resolveTaskArtifactPreviewUrl(baseTask)).toBe("/api/artifacts/run-artifact/polish/index.html");
  });

  it("falls back to the root run and default phase", () => {
    expect(
      resolveTaskArtifactPreviewUrl({
        ...baseTask,
        artifactRunId: null,
        artifactPhase: null,
      }),
    ).toBe(`/api/artifacts/run-root/${DEFAULT_FALLBACK_PHASE}/index.html`);
  });

  it("returns null when no run can serve an artifact", () => {
    expect(resolveTaskArtifactPreviewUrl({ ...baseTask, runId: null, artifactRunId: null })).toBeNull();
  });

  it("falls back to the default phase when artifactPhase is missing", () => {
    expect(
      resolveTaskArtifactPreviewUrl({
        ...baseTask,
        artifactRunId: null,
        artifactPhase: null,
      }),
    ).not.toBeNull();
  });
});

describe("buildTaskArtifactPreview", () => {
  it("uses the trimmed title first and falls back to the brief", () => {
    expect(buildTaskArtifactPreview({ ...baseTask, title: "  Project page  " }).title).toBe("Project page");
    expect(buildTaskArtifactPreview({ ...baseTask, title: "   " }).title).toBe("Make a landing page");
  });

  it("carries the v2 agent session id for workspace-backed previews", () => {
    expect(buildTaskArtifactPreview({ ...baseTask, agentSessionId: "session-1" }).agentSessionId).toBe("session-1");
  });

  it("keeps preview cache versions for session-backed previews without artifact URLs", () => {
    expect(
      buildTaskArtifactPreview({
        ...baseTask,
        runId: null,
        artifactRunId: null,
        agentSessionId: "session-1",
      }),
    ).toMatchObject({
      url: null,
      agentSessionId: "session-1",
      previewVersion: "2026-04-21T10:00:00.000Z",
    });
  });

  it("uses task activity as the preview cache version", () => {
    expect(buildTaskArtifactPreview(baseTask).previewVersion).toBe("2026-04-21T10:00:00.000Z");
    expect(buildTaskArtifactPreview({ ...baseTask, lastActivityAt: null }).previewVersion).toBe(
      "2026-04-20T10:00:00.000Z",
    );
  });

  it("prefers a captured server thumbnail", () => {
    expect(
      buildTaskArtifactPreview({
        ...baseTask,
        thumbnailUrl: "/previews/task-1.jpg",
        previewCapturedAt: "2026-07-31T12:00:00.000Z",
        previewStatus: "ready",
      }),
    ).toMatchObject({ thumbnailUrl: "/previews/task-1.jpg", shouldUseLivePreview: false });
  });

  it("uses an iframe only for a genuinely recent row-less task", () => {
    const now = new Date("2026-08-02T12:00:00.000Z");
    expect(
      buildTaskArtifactPreview(
        {
          ...baseTask,
          createdAt: new Date(now.getTime() - TASK_PREVIEW_LIVE_IFRAME_MAX_AGE_MS + 1).toISOString(),
          previewCapturedAt: null,
          previewStatus: null,
        },
        now,
      ),
    ).toMatchObject({ shouldUseLivePreview: true });
  });

  it("keeps an older row-less task on the branded placeholder path", () => {
    const now = new Date("2026-08-02T12:00:00.000Z");
    expect(
      buildTaskArtifactPreview(
        {
          ...baseTask,
          createdAt: new Date(now.getTime() - TASK_PREVIEW_LIVE_IFRAME_MAX_AGE_MS).toISOString(),
          previewCapturedAt: null,
          previewStatus: null,
        },
        now,
      ),
    ).toMatchObject({ shouldUseLivePreview: false });
  });

  it("keeps a recent blank or failed row without a good image on the branded placeholder path", () => {
    const now = new Date("2026-08-02T12:00:00.000Z");
    for (const previewStatus of ["blank", "failed"] as const) {
      expect(
        buildTaskArtifactPreview(
          {
            ...baseTask,
            createdAt: new Date(now.getTime() - 60_000).toISOString(),
            thumbnailUrl: null,
            lastGoodThumbnailUrl: null,
            previewCapturedAt: null,
            previewStatus,
          },
          now,
        ),
      ).toMatchObject({ url: "/api/artifacts/run-artifact/polish/index.html", shouldUseLivePreview: false });
    }
  });

  it("does not let a blank capture erase the last good thumbnail", () => {
    expect(
      buildTaskArtifactPreview({
        ...baseTask,
        thumbnailUrl: null,
        lastGoodThumbnailUrl: "/previews/last-good.jpg",
        previewCapturedAt: "2026-07-31T12:00:00.000Z",
        previewStatus: "blank",
      }),
    ).toMatchObject({ lastGoodThumbnailUrl: "/previews/last-good.jpg", shouldUseLivePreview: false });
  });
});

describe("groupTaskArtifactPreviewsByProject", () => {
  it("groups task preview states by project, newest first, with a per-project limit", () => {
    const grouped = groupTaskArtifactPreviewsByProject(
      [
        { ...baseTask, id: "old", lastActivityAt: "2026-04-20T10:00:00.000Z" },
        { ...baseTask, id: "new", artifactRunId: "new-run", lastActivityAt: "2026-04-22T10:00:00.000Z" },
        { ...baseTask, id: "no-project", projectId: null },
        { ...baseTask, id: "no-artifact", runId: null, artifactRunId: null },
        { ...baseTask, id: "v2", runId: null, artifactRunId: null, agentSessionId: "session-1" },
        { ...baseTask, id: "third", artifactRunId: "third-run", lastActivityAt: "2026-04-21T10:00:00.000Z" },
      ],
      3,
    );

    expect(grouped.get("project-1")?.map((preview) => preview.taskId)).toEqual(["new", "no-artifact", "v2"]);
    expect(grouped.has("no-project")).toBe(false);
  });
});

describe("selectPrimaryTaskArtifactPreview", () => {
  const now = new Date("2026-08-02T12:00:00.000Z");
  const preview = (id: string, overrides: Partial<Parameters<typeof buildTaskArtifactPreview>[0]> = {}) =>
    buildTaskArtifactPreview(
      {
        ...baseTask,
        id,
        runId: null,
        artifactRunId: null,
        previewCapturedAt: null,
        previewStatus: null,
        createdAt: now.toISOString(),
        ...overrides,
      },
      now,
    );

  it("prefers an older sibling's captured thumbnail over a newer preview-less draft", () => {
    const draft = preview("draft");
    const captured = preview("captured", { thumbnailUrl: "/previews/captured.jpg", previewStatus: "ready" });
    expect(selectPrimaryTaskArtifactPreview([draft, captured])?.taskId).toBe("captured");
  });

  it("prefers a last-good thumbnail like a live capture", () => {
    const draft = preview("draft");
    const lastGood = preview("last-good", { lastGoodThumbnailUrl: "/previews/last-good.jpg", previewStatus: "blank" });
    expect(selectPrimaryTaskArtifactPreview([draft, lastGood])?.taskId).toBe("last-good");
  });

  it("falls back to the newest live-preview candidate when no thumbnails exist", () => {
    const rowLessDraft = preview("row-less-draft", { agentSessionId: null });
    const live = preview("live", { agentSessionId: "session-1" });
    expect(selectPrimaryTaskArtifactPreview([rowLessDraft, live])?.taskId).toBe("live");
  });

  it("keeps the newest preview for the branded placeholder when nothing has media", () => {
    expect(selectPrimaryTaskArtifactPreview([preview("newest"), preview("older")])?.taskId).toBe("newest");
  });

  it("returns undefined for an empty group", () => {
    expect(selectPrimaryTaskArtifactPreview([])).toBeUndefined();
  });
});
