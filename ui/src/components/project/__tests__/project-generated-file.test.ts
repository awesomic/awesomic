import { describe, expect, test } from "bun:test";
import type { ProjectFile } from "../../../api/files";
import type { ServerTask } from "../../../api/types";
import type { Task } from "../../../stores/task-store";
import { partitionProjectFiles, resolveGeneratedFileTaskId } from "../project-generated-file";

function file(overrides: Partial<ProjectFile> = {}): ProjectFile {
  return {
    id: "file-1",
    projectId: "project-1",
    parentFolderId: null,
    kind: "generated_artifact",
    name: "landing.html",
    mimeType: "text/html",
    sizeBytes: 100,
    storagePath: "teams/team-1/projects/project-1/files/file-1/v1.html",
    externalUrl: null,
    purpose: null,
    labels: [],
    metadata: {},
    uploadStatus: "active",
    currentVersionId: "version-1",
    sourceRunId: "run-1",
    sourceTaskId: null,
    sourceTaskTitle: null,
    sourceTaskBrief: null,
    sourceTaskCreatedByName: null,
    sourceTaskCreatedByEmail: null,
    uploadedBy: null,
    uploadedByName: null,
    uploadedByEmail: null,
    createdAt: "2026-04-25T00:00:00Z",
    updatedAt: "2026-04-25T00:00:00Z",
    deletedAt: null,
    ...overrides,
  };
}

function task(overrides: Partial<Task> = {}): Task {
  return {
    id: "task-1",
    title: "Landing",
    brief: "Create landing",
    runId: "run-1",
    artifactRunId: "artifact-run-1",
    status: "completed",
    createdAt: "2026-04-25T00:00:00Z",
    artifactPhase: "ui_design",
    commentRunId: null,
    creatorName: null,
    createdBy: null,
    hasVariations: false,
    hasMultiPage: false,
    latestRunParentId: null,
    projectId: "project-1",
    ...overrides,
  };
}

function serverTask(overrides: Partial<ServerTask> = {}): ServerTask {
  return {
    id: "server-task-1",
    title: "Landing",
    brief: "Create landing",
    status: "completed",
    createdAt: "2026-04-25T00:00:00Z",
    updatedAt: "2026-04-25T00:00:00Z",
    projectId: "project-1",
    latestRun: {
      id: "run-1",
      status: "completed",
      startedAt: "2026-04-25T00:00:00Z",
      endedAt: "2026-04-25T00:01:00Z",
      parentRunId: null,
    },
    artifactRunId: "artifact-run-1",
    artifactPhase: "ui_design",
    ...overrides,
  };
}

describe("resolveGeneratedFileTaskId", () => {
  test("uses file-level source task id before loaded task caches", () => {
    expect(resolveGeneratedFileTaskId(file({ sourceTaskId: "source-task-1", sourceRunId: null }), [], [])).toBe(
      "source-task-1",
    );
  });

  test("matches loaded global task artifact run first", () => {
    expect(
      resolveGeneratedFileTaskId(
        file({ sourceRunId: "artifact-run-2" }),
        [],
        [task({ id: "task-2", artifactRunId: "artifact-run-2" })],
      ),
    ).toBe("task-2");
  });

  test("falls back to project task latest run", () => {
    expect(
      resolveGeneratedFileTaskId(
        file({ sourceRunId: "run-3" }),
        [
          serverTask({
            id: "task-3",
            latestRun: {
              id: "run-3",
              status: "completed",
              startedAt: "2026-04-25T00:00:00Z",
              endedAt: "2026-04-25T00:01:00Z",
              parentRunId: null,
            },
          }),
        ],
        [],
      ),
    ).toBe("task-3");
  });

  test("ignores non-generated files", () => {
    expect(resolveGeneratedFileTaskId(file({ kind: "file" }), [serverTask()], [task()])).toBe(null);
  });
});

describe("partitionProjectFiles", () => {
  test("splits uploaded files from generated artifacts (P2-7 unify)", () => {
    const uploaded = file({ id: "u-1", kind: "file", name: "logo.png" });
    const designMd = file({ id: "d-1", kind: "design_md", name: "DESIGN.md" });
    const generated = file({ id: "g-1", kind: "generated_artifact", name: "index.html" });

    const result = partitionProjectFiles([uploaded, generated, designMd]);

    expect(result.uploaded.map((f) => f.id)).toEqual(["u-1", "d-1"]);
    expect(result.generated.map((f) => f.id)).toEqual(["g-1"]);
  });

  test("edge: generated-only project still surfaces its artifacts (was empty in Files view)", () => {
    // The E2E regression: a fresh project whose only content is the agent's
    // generation output rendered "No files or folders yet" because the Files
    // view filtered every generated_artifact out. Both buckets must reflect
    // the input so the list can show the generation.
    const onlyGenerated = [
      file({ id: "g-1", kind: "generated_artifact", name: "index.html" }),
      file({ id: "g-2", kind: "generated_artifact", name: "images/img-1.png", mimeType: "image/png" }),
    ];

    const result = partitionProjectFiles(onlyGenerated);

    expect(result.uploaded).toEqual([]);
    expect(result.generated.map((f) => f.id)).toEqual(["g-1", "g-2"]);
  });
});
