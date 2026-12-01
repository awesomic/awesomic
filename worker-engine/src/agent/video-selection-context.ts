/**
 * Video Studio selection context — the "what the user is looking at" payload a
 * chat message can carry from the Video Studio panel (project + selected node +
 * selected take/asset). Mirrors `prompt-attachments.ts`: validated at the API
 * boundary (agent-message route), persisted inside the user message envelope
 * content, extracted back out by the agent worker, and rendered into the
 * provider prompt by `buildWorkspacePrompt`.
 */

import type { AgentVideoNodeType } from "../video-studio/agent-composition.ts";
import { SOMIC_VIDEO_STUDIO_TOOL_NAMES } from "./capabilities/video-studio-tool.ts";

/**
 * Node types a selection may reference. Mirrors `AgentVideoNodeType`
 * (`video-studio/agent-composition.ts`); the `satisfies` clause fails to
 * compile if an entry stops being a valid node type.
 */
export const VIDEO_SELECTION_NODE_TYPES = [
  "text_input",
  "image_input",
  "image_generation",
  "video_generation",
  "clip_sequence",
] as const satisfies readonly AgentVideoNodeType[];

export type VideoSelectionNodeType = (typeof VIDEO_SELECTION_NODE_TYPES)[number];

export interface VideoSelectionContext {
  videoProjectId: string;
  graphRevision?: number;
  nodeId?: string;
  nodeType?: VideoSelectionNodeType;
  assetId?: string;
}

export function isVideoSelectionContext(value: unknown): value is VideoSelectionContext {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const context = value as Record<string, unknown>;
  if (typeof context.videoProjectId !== "string" || context.videoProjectId.length === 0) return false;
  if (
    context.graphRevision !== undefined &&
    (typeof context.graphRevision !== "number" || !Number.isInteger(context.graphRevision) || context.graphRevision < 0)
  ) {
    return false;
  }
  if (context.nodeId !== undefined && typeof context.nodeId !== "string") return false;
  if (context.assetId !== undefined && typeof context.assetId !== "string") return false;
  if (
    context.nodeType !== undefined &&
    !(VIDEO_SELECTION_NODE_TYPES as readonly string[]).includes(context.nodeType as string)
  ) {
    return false;
  }
  return true;
}

/** Extract a valid selection context from persisted user-message content. */
export function extractPromptVideoContext(raw: unknown): VideoSelectionContext | null {
  if (!raw || typeof raw !== "object") return null;
  const videoContext = (raw as { videoContext?: unknown }).videoContext;
  return isVideoSelectionContext(videoContext) ? videoContext : null;
}

export interface NativeVideoStudioRuntimeAvailability {
  hasVideoContext: boolean;
  allowedTools: readonly string[];
  hasVideoStudioServer: boolean;
  sandboxed: boolean;
  hasVideoStudioBrokerToken: boolean;
}

/** Fail before starting a provider (and before it can choose a paid fallback). */
export function assertNativeVideoStudioRuntimeAvailable(input: NativeVideoStudioRuntimeAvailability): void {
  if (!input.hasVideoContext) return;
  const missingTools = SOMIC_VIDEO_STUDIO_TOOL_NAMES.filter((toolName) => !input.allowedTools.includes(toolName));
  if (!input.hasVideoStudioServer || missingTools.length > 0) {
    const detail = missingTools.length > 0 ? ` Missing tools: ${missingTools.join(", ")}.` : "";
    throw new Error(
      `Native Video Studio canvas tools are unavailable for this turn.${detail} No Remotion or paid generic-video fallback was attempted.`,
    );
  }
  if (input.sandboxed && !input.hasVideoStudioBrokerToken) {
    throw new Error(
      "Native Video Studio broker authorization is unavailable for this sandbox turn. No Remotion or paid generic-video fallback was attempted.",
    );
  }
}

/**
 * Render the validated, system-owned native-canvas routing block. Empty when
 * there is no selection. The referenced ids remain data; the routing rules are
 * trusted host instructions that keep the agent on scoped MCP tools.
 */
export function formatVideoSelectionContext(context: VideoSelectionContext | null | undefined): string[] {
  if (!context) return [];
  const lines = [
    "Native Video Studio canvas mode (system-owned routing):",
    "- This validated context means the user's request targets the open native Video Studio canvas, even when they simply say to build, make, generate, or edit a video.",
    `- The user currently has Video Studio project ${sanitizeIdForPrompt(context.videoProjectId)} open.`,
  ];
  if (context.graphRevision !== undefined) {
    lines.push(`- Graph revision: ${context.graphRevision}. Use it as base_revision for preview/apply.`);
  }
  if (context.nodeId) {
    const nodeType = context.nodeType ? ` (${context.nodeType})` : "";
    lines.push(`- Selected node: ${sanitizeIdForPrompt(context.nodeId)}${nodeType}.`);
  }
  if (context.assetId) {
    lines.push(`- Selected take/asset: ${sanitizeIdForPrompt(context.assetId)}.`);
  }
  lines.push(
    `- Use only the native Video Studio MCP tools for the canvas (${SOMIC_VIDEO_STUDIO_TOOL_NAMES.join(", ")}). Start by inspecting the project; preview semantic edits before applying them with explicit confirmation and the inspected revision.`,
    "- For `client_mutation_id`, use a short stable label such as `run-shot-1-r4`; it does not need to be a UUID. Reuse the exact label when retrying the same action, and use a different label for a different edit/run/export.",
    "- Express the requested production as native Studio nodes: `text_input` owns prompt/copy, `image_input` references an existing project image asset, `image_generation` creates a keyframe/reference image, `video_generation` creates a shot/take, and the single `clip_sequence` owns final take order. Reuse and update relevant existing nodes; add only the nodes the requested edit needs.",
    "- Wire native ports exactly: `text_input.out -> image_generation.prompt or video_generation.prompt`; `image_input.out` or `image_generation.out -> image_generation.reference or video_generation.first_frame/last_frame/reference/image`; `video_generation.out -> clip_sequence.clip`.",
    "- Honor the project's inspected `excluded_video_models` policy for every run. Never select, retain, or switch to an excluded model; ask the user to change the project policy if their request requires one.",
    "- For the default/Veo path, connect a generated image to `video_generation.first_frame`, not `reference`. Only use `reference` when the inspected node already names an allowed model whose capabilities support reference images. Seedance remains a valid provider only when it is not excluded and the user chooses it or the selected node already uses it; never switch providers merely to make an unsupported wire pass.",
    "- Veo 3.1 and Veo 3.1 Lite accept exactly 4, 6, or 8 seconds per generated clip. When an inspected or newly selected node uses either Veo model, set a supported duration before the first run; never retry a rejected 5-second request unchanged.",
    "- Run each upstream image_generation node before its dependent video_generation node. Inspect until the native generated asset/take is present, use `select_take`/`reorder_sequence` to curate `clip_sequence`, then export it.",
    "- Run an `image_generation` or `video_generation` node with `mcp__video_studio__run_video_studio_node` and `confirm_generation: true`. Assemble the connected `clip_sequence` with `mcp__video_studio__export_video_studio_sequence` and `confirm_export: true`.",
    // These two rules used to be relaxed when a regex found "standalone" or
    // "separate file" in the prompt. The escape hatch was prompt inference and
    // it re-enabled paid generic generation inside canvas mode; the tools are
    // now removed for the whole turn, so the wording states the real inventory.
    "- Do NOT run the `remotion-video` doctor or wrapper in native canvas mode. Do NOT call generic `mcp__imagegen__generate_image` or `mcp__imagegen__edit_image`; those create disconnected workspace files instead of native Studio assets.",
    "- Do NOT call `mcp__imagegen__generate_video`; that creates a disconnected paid file instead of a native Studio take.",
    "- Never edit the video graph via raw SQL or direct database access.",
    "- If any native Video Studio tool is unavailable, stop and explain the missing native capability. Never fall back to Remotion or generic video generation.",
  );
  return lines;
}

/**
 * Ids are UUID-validated at the API boundary, but the queued-turn path carries
 * them through job payloads — strip anything outside a conservative id charset
 * before prompt interpolation (defense in depth, mirrors prompt-attachments).
 */
function sanitizeIdForPrompt(id: string): string {
  return id.replace(/[^a-zA-Z0-9_-]+/g, "").slice(0, 64);
}
