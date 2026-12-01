import { describe, expect, test } from "bun:test";
import { resolveAgentTaskMetadata } from "../agent-task-metadata";

describe("resolveAgentTaskMetadata", () => {
  test("prefers the hydrated task-list row when it exists", () => {
    const metadata = resolveAgentTaskMetadata({
      taskId: "70611e3b-c599-4895-a8ab-8d84031af86d",
      task: {
        title: "Stored title",
        brief: "Stored brief",
        projectId: "project-from-list",
        artifactRunId: "run-1",
        artifactPhase: "ui_design",
        externalOrigin: { clientLabel: "Desktop helper" },
      },
      detail: {
        title: "Direct title",
        brief: "Direct brief",
        projectId: "project-from-detail",
      },
    });

    expect(metadata.projectId).toBe("project-from-list");
    expect(metadata.taskTitle).toBe("Stored title");
    expect(metadata.legacyArtifact).toEqual({ runId: "run-1", phase: "ui_design" });
    expect(metadata.externalOrigin).toEqual({ clientLabel: "Desktop helper" });
  });

  test("keeps the stored title for renaming and shows machine paths plainly", () => {
    const stored = "Saved /vercel/sandbox/artifacts/projects/3d72c41b-5c04-4b74-ae01-2f541cc4e24d/report.md";
    const metadata = resolveAgentTaskMetadata({
      taskId: "70611e3b-c599-4895-a8ab-8d84031af86d",
      task: { title: stored, brief: "", projectId: null, artifactRunId: null, artifactPhase: null },
      detail: null,
    });

    expect(metadata.taskTitle).toBe(stored);
    expect(metadata.shownTaskTitle).toBe("Saved ./report.md");
  });

  test("uses direct task detail when the bulk task list is missing the current task", () => {
    const metadata = resolveAgentTaskMetadata({
      taskId: "70611e3b-c599-4895-a8ab-8d84031af86d",
      task: null,
      detail: {
        title: "Replace banner text with Aweosmic Studio + Cerebras",
        brief: "Replace banner text",
        projectId: "dfde6339-146c-4a92-b7e6-1f2e29dc500c",
        externalOrigin: { clientLabel: "Editor helper" },
      },
    });

    expect(metadata.projectId).toBe("dfde6339-146c-4a92-b7e6-1f2e29dc500c");
    expect(metadata.taskTitle).toBe("Replace banner text with Aweosmic Studio + Cerebras");
    expect(metadata.legacyArtifact).toBeNull();
    expect(metadata.externalOrigin).toEqual({ clientLabel: "Editor helper" });
  });

  test("falls back to the task id when neither cache has a usable title", () => {
    const metadata = resolveAgentTaskMetadata({
      taskId: "70611e3b-c599-4895-a8ab-8d84031af86d",
      task: null,
      detail: { title: null, brief: "", projectId: null },
    });

    expect(metadata.taskTitle).toBe("Task 70611e3b");
    expect(metadata.projectId).toBeNull();
  });
});
