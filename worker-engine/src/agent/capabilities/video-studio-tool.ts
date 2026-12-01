/**
 * Video Studio MCP capability contract.
 *
 * The server implementation lives in `src/tools/mcp-video-studio.ts` (stdio,
 * team-scoped via SOMIC_TASK_ID. Semantic edits are revisioned/idempotent and
 * explicitly confirmed; the composition tools remain as compatibility helpers.
 * This module owns the wire-visible
 * names: the server key and the generated `mcp__video_studio__*` tool names.
 *
 * The UI handoff card (`ui/src/lib/video-studio-handoff.ts`) keys off
 * `mcp__video_studio__save_video_studio_composition` in transcript tool events —
 * the server key MUST stay `video_studio` (characterization test:
 * `__tests__/video-studio-tool.test.ts`).
 */

export const VIDEO_STUDIO_MCP_SERVER = "video_studio" as const;

export const VIDEO_STUDIO_TOOL_NAMES = {
  inspectProject: "inspect_video_studio_project",
  previewComposition: "preview_video_studio_composition",
  saveComposition: "save_video_studio_composition",
  previewEdit: "preview_video_studio_edit",
  applyEdit: "apply_video_studio_edit",
  runNode: "run_video_studio_node",
  exportSequence: "export_video_studio_sequence",
} as const;

export const CANONICAL_VIDEO_GENERATE_TOOL_NAME = "video_generate_shot" as const;

export const SOMIC_VIDEO_STUDIO_TOOL_NAMES = [
  `mcp__${VIDEO_STUDIO_MCP_SERVER}__${VIDEO_STUDIO_TOOL_NAMES.inspectProject}`,
  `mcp__${VIDEO_STUDIO_MCP_SERVER}__${VIDEO_STUDIO_TOOL_NAMES.previewComposition}`,
  `mcp__${VIDEO_STUDIO_MCP_SERVER}__${VIDEO_STUDIO_TOOL_NAMES.saveComposition}`,
  `mcp__${VIDEO_STUDIO_MCP_SERVER}__${VIDEO_STUDIO_TOOL_NAMES.previewEdit}`,
  `mcp__${VIDEO_STUDIO_MCP_SERVER}__${VIDEO_STUDIO_TOOL_NAMES.applyEdit}`,
  `mcp__${VIDEO_STUDIO_MCP_SERVER}__${VIDEO_STUDIO_TOOL_NAMES.runNode}`,
  `mcp__${VIDEO_STUDIO_MCP_SERVER}__${VIDEO_STUDIO_TOOL_NAMES.exportSequence}`,
] as const;

export const SOMIC_CANONICAL_VIDEO_STUDIO_TOOL_NAMES = [
  `mcp__${VIDEO_STUDIO_MCP_SERVER}__${CANONICAL_VIDEO_GENERATE_TOOL_NAME}`,
] as const;

// Static graph-edit guidance for the agent that owns this tool lives in the
// scoped agent prompt (`capabilities/agents/motion-designer.yaml`) — the tool
// is not always-on, so it must NOT be injected globally the way
// `STUDIO_PLAN_PROMPT` is. The per-message "what the user has open" guidance is
// built dynamically in `agent/video-selection-context.ts`. No exported prompt
// constant here: an unwired one would be a third, silently-diverging copy (§6).
