/**
 * Tests for the per-task file usage API client.
 *
 * Pattern parity (§16): URL builder + Valibot schema happy/edge cases.
 * Transport behavior is covered by api/client.ts tests.
 */

import { describe, expect, it } from "bun:test";
import * as v from "valibot";
import { buildTaskFileUsagePath, TaskFileUsageSchema } from "../file-usage";

describe("buildTaskFileUsagePath", () => {
  it("targets the task-scoped file usage endpoint", () => {
    expect(buildTaskFileUsagePath("task-1")).toBe("/agent/tasks/task-1/file-usage");
  });
});

describe("TaskFileUsageSchema", () => {
  it("accepts a recorded project file usage row after case conversion", () => {
    const result = v.safeParse(TaskFileUsageSchema, {
      taskId: "00000000-0000-0000-0000-000000000099",
      fileId: "00000000-0000-0000-0000-000000000001",
      fileName: "brand-logo.svg",
      path: "references/brand-logo.svg",
      usageType: "reused_asset",
      phase: "ui_design",
      role: "ui_designer",
      recordedAt: "2026-05-03T12:00:00.000Z",
    });

    expect(result.success).toBe(true);
  });

  it("rejects unknown usageType values so backend enum drift is not silent", () => {
    const result = v.safeParse(TaskFileUsageSchema, {
      fileId: "f1",
      fileName: "brand-logo.svg",
      usageType: "copied_somehow",
      phase: "ui_design",
      role: "ui_designer",
      recordedAt: "2026-05-03T12:00:00.000Z",
    });

    expect(result.success).toBe(false);
  });
});
