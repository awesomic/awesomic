import { describe, expect, test } from "bun:test";
import { loadRuntimeCapabilityConfig, type RuntimeCapabilityContext } from "../runtime-config.ts";
import { SOMIC_CANONICAL_VIDEO_STUDIO_TOOL_NAMES, SOMIC_VIDEO_STUDIO_TOOL_NAMES } from "../video-studio-tool.ts";

const providers = ["claude", "codex", "cursor", "opencode"] as const;
const base = { sessionId: "session", taskId: "task", cwdPath: "/tmp/task", env: {} };
const selection = { videoProjectId: "11111111-2222-4333-8444-555555555555" };
const OFF_NOTICE = "Video Studio is switched off (Admin -> Infra)";

const isVideoStudioTool = (tool: string): boolean => tool.startsWith("mcp__video_studio__");

/** The turn shapes that expose Video Studio when the switch is on: a project, and a selected canvas. */
const turns: ReadonlyArray<[string, Partial<RuntimeCapabilityContext>]> = [
  ["project turn", { projectId: "project" }],
  ["selected canvas", { videoContext: selection }],
  ["project turn with a selected canvas", { projectId: "project", videoContext: selection }],
  ["plain turn", {}],
];

describe("Video Studio switch in the agent runtime", () => {
  for (const provider of providers) {
    for (const [name, turn] of turns) {
      for (const [label, flag] of [
        ["absent", {}],
        ["false", { videoStudioEnabled: false }],
      ] as const) {
        test(`${provider} ${name}, switch ${label}: no video_studio server, tools or timeline guidance`, async () => {
          const config = await loadRuntimeCapabilityConfig({ ...base, provider, ...turn, ...flag });

          expect(config.mcpServers).not.toHaveProperty("video_studio");
          expect(config.allowedTools.filter(isVideoStudioTool)).toEqual([]);
          for (const tool of [...SOMIC_VIDEO_STUDIO_TOOL_NAMES, ...SOMIC_CANONICAL_VIDEO_STUDIO_TOOL_NAMES]) {
            expect(config.allowedTools).not.toContain(tool);
          }
          // The Video tab does not exist: no timeline recipe, no canvas routing, and a plain notice.
          expect(config.runtimeCapabilityPrompt).not.toContain('"schema_version": 1');
          expect(config.runtimeCapabilityPrompt).toContain(OFF_NOTICE);
          expect(config.runtimeCapabilityPrompt).not.toContain("Native Video Studio canvas mode");
          if (provider === "claude") {
            for (const agent of Object.values(config.agents ?? {})) {
              expect(agent.tools?.filter(isVideoStudioTool) ?? []).toEqual([]);
              expect(agent.mcpServers ?? []).not.toContain("video_studio");
            }
            const motion = config.agents?.["motion-designer"];
            expect(motion?.prompt).toContain(OFF_NOTICE);
            expect(motion?.prompt).not.toContain('"schema_version": 1');
          }
        });
      }
    }
  }

  test("a stale canvas selection is ignored while the switch is off: media tools keep their ordinary rules", async () => {
    const off = await loadRuntimeCapabilityConfig({ ...base, provider: "codex", videoContext: selection });
    const plain = await loadRuntimeCapabilityConfig({ ...base, provider: "codex" });
    expect(off.allowedTools).toContain("mcp__imagegen__generate_image");
    expect([...off.allowedTools].sort()).toEqual([...plain.allowedTools].sort());
  });

  test("a project turn with the switch off keeps no video generator of either kind", async () => {
    const config = await loadRuntimeCapabilityConfig({ ...base, provider: "codex", projectId: "project" });
    expect(config.allowedTools).not.toContain("mcp__imagegen__generate_video");
    expect(config.allowedTools).not.toContain("mcp__video_studio__video_generate_shot");
  });

  test("the switch on restores the project turn's video_studio server and guide", async () => {
    for (const provider of providers) {
      const config = await loadRuntimeCapabilityConfig({
        ...base,
        provider,
        projectId: "project",
        videoStudioEnabled: true,
      });
      expect(config.mcpServers).toHaveProperty("video_studio");
      expect(config.allowedTools).toEqual(expect.arrayContaining([...SOMIC_CANONICAL_VIDEO_STUDIO_TOOL_NAMES]));
      expect(config.runtimeCapabilityPrompt).toContain('"schema_version": 1');
      expect(config.runtimeCapabilityPrompt).not.toContain(OFF_NOTICE);
    }
  });

  test("only an explicit true turns it on", async () => {
    const truthy = await loadRuntimeCapabilityConfig({
      ...base,
      provider: "codex",
      projectId: "project",
      videoStudioEnabled: 1 as unknown as boolean,
    });
    expect(truthy.mcpServers).not.toHaveProperty("video_studio");
  });
});
