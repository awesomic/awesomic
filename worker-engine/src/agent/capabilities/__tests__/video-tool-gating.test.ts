import { describe, expect, test } from "bun:test";
import { loadRuntimeCapabilityConfig } from "../runtime-config.ts";
import { SOMIC_CANONICAL_VIDEO_STUDIO_TOOL_NAMES, SOMIC_VIDEO_STUDIO_TOOL_NAMES } from "../video-studio-tool.ts";

const base = { provider: "codex" as const, sessionId: "session-1", taskId: "task-1", cwdPath: "/tmp/task", env: {} };
const enabled = { ...base, videoStudioEnabled: true };

describe("Video Studio runtime tool gating", () => {
  test("canonical task exposes only video_generate_shot", async () => {
    const config = await loadRuntimeCapabilityConfig({ ...enabled, projectId: "project-1" });
    expect(config.allowedTools.filter((tool) => tool.includes("video_studio"))).toEqual([
      ...SOMIC_CANONICAL_VIDEO_STUDIO_TOOL_NAMES,
    ]);
    expect(config.allowedTools).not.toEqual(expect.arrayContaining([...SOMIC_VIDEO_STUDIO_TOOL_NAMES]));
  });

  test("legacy videoContext task exposes only the seven legacy tools", async () => {
    const config = await loadRuntimeCapabilityConfig({
      ...enabled,
      videoContext: { videoProjectId: "11111111-2222-4333-8444-555555555555" },
    });
    expect(config.allowedTools.filter((tool) => tool.includes("video_studio"))).toEqual([
      ...SOMIC_VIDEO_STUDIO_TOOL_NAMES,
    ]);
    expect(config.allowedTools).not.toContain(SOMIC_CANONICAL_VIDEO_STUDIO_TOOL_NAMES[0]);
  });

  test("context-less task exposes neither canonical nor legacy Video Studio tools", async () => {
    const config = await loadRuntimeCapabilityConfig(enabled);
    expect(config.allowedTools).not.toEqual(expect.arrayContaining([...SOMIC_CANONICAL_VIDEO_STUDIO_TOOL_NAMES]));
    expect(config.allowedTools).not.toEqual(expect.arrayContaining([...SOMIC_VIDEO_STUDIO_TOOL_NAMES]));
  });
});
