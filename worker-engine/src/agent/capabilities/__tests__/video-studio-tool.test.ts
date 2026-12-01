import { describe, expect, test } from "bun:test";
import {
  SOMIC_VIDEO_STUDIO_TOOL_NAMES,
  VIDEO_STUDIO_MCP_SERVER,
  VIDEO_STUDIO_TOOL_NAMES,
} from "../video-studio-tool.ts";

describe("video studio MCP contract", () => {
  // Characterization (AGENTS.md § Non-negotiable implementation rules): the UI handoff card
  // (ui/src/lib/video-studio-handoff.ts) matches transcript tool_use events by
  // the literal name `mcp__video_studio__save_video_studio_composition`.
  // Renaming the server key or a tool silently kills the handoff card.
  test("pins the wire-visible server key and generated tool names", () => {
    expect(VIDEO_STUDIO_MCP_SERVER).toBe("video_studio");
    expect(VIDEO_STUDIO_TOOL_NAMES).toEqual({
      inspectProject: "inspect_video_studio_project",
      previewComposition: "preview_video_studio_composition",
      saveComposition: "save_video_studio_composition",
      previewEdit: "preview_video_studio_edit",
      applyEdit: "apply_video_studio_edit",
      runNode: "run_video_studio_node",
      exportSequence: "export_video_studio_sequence",
    });
    expect([...SOMIC_VIDEO_STUDIO_TOOL_NAMES]).toEqual([
      "mcp__video_studio__inspect_video_studio_project",
      "mcp__video_studio__preview_video_studio_composition",
      "mcp__video_studio__save_video_studio_composition",
      "mcp__video_studio__preview_video_studio_edit",
      "mcp__video_studio__apply_video_studio_edit",
      "mcp__video_studio__run_video_studio_node",
      "mcp__video_studio__export_video_studio_sequence",
    ]);
  });

  // The tool names must match what the MCP server actually registers in
  // src/tools/mcp-video-studio.ts (`server.tool("preview_…" / "save_…")`).
  test("server implementation registers exactly these tool names", async () => {
    const source = await Bun.file(new URL("../../../tools/mcp-video-studio.ts", import.meta.url)).text();
    for (const contractKey of Object.keys(VIDEO_STUDIO_TOOL_NAMES)) {
      expect(source).toContain(`VIDEO_STUDIO_TOOL_NAMES.${contractKey}`);
    }
    expect(source).toContain("registerVideoStudioTools");
  });

  test("motion-designer canonical and generated Codex prompts expose every scoped tool", async () => {
    const [canonical, codex] = await Promise.all([
      Bun.file(new URL("../agents/motion-designer.yaml", import.meta.url)).text(),
      Bun.file(new URL("../../../../.codex/agents/motion-designer.toml", import.meta.url)).text(),
    ]);
    for (const toolName of SOMIC_VIDEO_STUDIO_TOOL_NAMES) {
      expect(canonical).toContain(toolName);
      expect(codex).toContain(toolName);
    }
    expect(canonical).toContain("VIDEO_GRAPH_CONFLICT");
    expect(codex).toContain("VIDEO_GRAPH_CONFLICT");
    for (const prompt of [canonical, codex]) {
      expect(prompt).toContain("Canonical project Video editor");
      expect(prompt).toContain("takes priority over legacy graph guidance");
      expect(prompt).toContain("Only without canonical project context");
      expect(prompt).toContain("Do not run the");
      expect(prompt).toContain("`remotion-video` doctor or wrapper");
      expect(prompt).toContain("`mcp__imagegen__generate_video`");
      expect(prompt).toContain("`first_frame`");
      expect(prompt).toContain("workspace image");
      expect(prompt).toContain("returned video `url`");
      expect(prompt).not.toContain("returned video `workspace_path`");
      expect(prompt).toContain("confirm_generation: true");
      expect(prompt).toContain("confirm_export: true");
      expect(prompt).toContain("Studio metadata checks do not inspect rendered frames or motion");
      expect(prompt).toContain("`review_mode: visual`");
      expect(prompt).toContain("`evidence_frames`");
      expect(prompt).toContain("`UNVERIFIED`");
      expect(prompt).not.toContain("run its gate check");
    }
  });
});
