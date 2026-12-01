/**
 * Chat attribution for videos produced by the imagegen MCP server.
 *
 * A generated video only becomes a file card through an explicit artifact
 * manifest entry — `artifact-discovery.ts` auto-discovers archives and
 * documents, never `.mp4`. That manifest is chat-private: it lives at the chat
 * context root, which `chat-context-paths.ts` deliberately keeps OUTSIDE the
 * project workspace, while the imagegen MCP subprocess is confined to
 * `SOMIC_TASK_CWD` — the one project tree every chat of the project shares. So
 * the tool cannot name the chat it is generating for, exactly as it cannot
 * reach the database to bill its own spend.
 *
 * This is the same seam `mcp-usage-extractor.ts` uses for that billing problem:
 * the tool reports what it made in its result JSON, and the worker — the only
 * actor that knows which chat the turn belongs to — records it. Pair each
 * `generate_video` tool_use with its tool_result and report the workspace-
 * relative path the turn produced.
 *
 * Deliberately bounded: the tool result crosses the provider transcript, so
 * only a workspace-relative `.mp4` path and a label leave this module, and the
 * path is re-validated against the settled workspace at the write site before
 * it is ever named in a manifest.
 */

import { GENERATED_VIDEO_FILE_EXTENSION } from "@/tools/imagegen/video-storage.ts";

/** Runtime tool name for the imagegen video generator, on every provider. */
const GENERATE_VIDEO_TOOL_SUFFIX = "generate_video";
/** Guards against a pathological transcript value reaching path handling. */
const MAX_WORKSPACE_PATH_LENGTH = 1024;

export interface ExtractedGeneratedVideo {
  /** Workspace-relative path the tool reported (for example `videos/clip.mp4`). */
  workspacePath: string;
  /** Display label for the file card. */
  label: string;
}

/** Accepts any event envelope; the content shape is narrowed at runtime. */
interface EnvelopeLike {
  content: unknown;
}

function parsedResultObjects(rawOutput: unknown): Record<string, unknown>[] {
  // Cursor keeps the MCP result under `success`, with `{ text: { text } }` blocks.
  const cursorSuccess =
    rawOutput && typeof rawOutput === "object" && !Array.isArray(rawOutput)
      ? (rawOutput as Record<string, unknown>).success
      : undefined;
  const output =
    cursorSuccess && typeof cursorSuccess === "object" && !Array.isArray(cursorSuccess) ? cursorSuccess : rawOutput;
  const texts: string[] = [];
  const objects: Record<string, unknown>[] = [];
  const blocks =
    output && typeof output === "object" && !Array.isArray(output)
      ? (output as Record<string, unknown>).content
      : output;
  if (typeof output === "string") texts.push(output);
  else if (Array.isArray(blocks)) {
    for (const block of blocks) {
      if (!block || typeof block !== "object") continue;
      const text = (block as Record<string, unknown>).text;
      if (typeof text === "string") texts.push(text);
      else if (text && typeof text === "object" && typeof (text as Record<string, unknown>).text === "string") {
        texts.push((text as Record<string, unknown>).text as string);
      }
    }
  }
  if (output && typeof output === "object" && !Array.isArray(output)) {
    const record = output as Record<string, unknown>;
    for (const structured of [record.structuredContent, record.structured_content]) {
      if (typeof structured === "string") texts.push(structured);
      else if (structured && typeof structured === "object" && !Array.isArray(structured)) {
        objects.push(structured as Record<string, unknown>);
      }
    }
    // An already-unwrapped result (`{ url, image_id }` or `{ variants }`) is the payload itself.
    const wrapped =
      "content" in record || record.structuredContent !== undefined || record.structured_content !== undefined;
    if (!wrapped) objects.push(record);
  }
  for (const text of texts) {
    try {
      const parsed = JSON.parse(text) as unknown;
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        objects.push(parsed as Record<string, unknown>);
      }
    } catch {
      // A non-JSON block is normal here: the tool also emits prose blocks.
    }
  }
  return objects;
}

/**
 * Admits only the one file type `generate_video` saves (closed set: `.mp4`,
 * case-insensitive). The registration stamps `mimeType: "video/mp4"`, so any
 * other name — `notes.txt`, `.env` — would hand an unrelated workspace file to
 * the chat as a video download.
 */
export function isGeneratedVideoPath(path: string): boolean {
  const name = path.slice(path.lastIndexOf("/") + 1).toLowerCase();
  return name.length > GENERATED_VIDEO_FILE_EXTENSION.length && name.endsWith(GENERATED_VIDEO_FILE_EXTENSION);
}

function workspaceRelativePath(raw: unknown, admits: (path: string) => boolean = isGeneratedVideoPath): string | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > MAX_WORKSPACE_PATH_LENGTH) return null;
  // Absolute and scheme-qualified values name a filesystem the worker does not
  // share with the tool (a sandbox path, or the `file://` storage fallback).
  if (trimmed.startsWith("/") || trimmed.includes("://")) return null;
  const segments = trimmed.split("/");
  if (segments.some((segment) => segment === "" || segment === "." || segment === "..")) return null;
  if (!admits(trimmed)) return null;
  return segments.join("/");
}

export function createMcpGeneratedVideoExtractor() {
  const openVideoToolIds = new Set<string>();

  return {
    /** Observe one event envelope; returns a generated video once it settles. */
    observe(env: EnvelopeLike): ExtractedGeneratedVideo | null {
      const content = env.content;
      if (!content || typeof content !== "object") return null;
      const c = content as Record<string, unknown>;
      const toolUseId = c.toolUseId;
      if (typeof toolUseId !== "string") return null;

      if (c.type === "tool_use") {
        const toolName = c.toolName;
        if (typeof toolName === "string" && toolName.endsWith(GENERATE_VIDEO_TOOL_SUFFIX)) {
          openVideoToolIds.add(toolUseId);
        }
        return null;
      }

      if (c.type !== "tool_result") return null;
      if (!openVideoToolIds.delete(toolUseId)) return null;
      if (c.isError === true) return null;

      for (const candidate of parsedResultObjects(c.output)) {
        const workspacePath = workspaceRelativePath(candidate.url);
        if (!workspacePath) continue;
        return {
          workspacePath,
          label: workspacePath.slice(workspacePath.lastIndexOf("/") + 1),
        };
      }
      return null;
    },
  };
}

const GENERATE_IMAGE_TOOL_SUFFIXES = ["generate_image", "edit_image"];
const GENERATED_IMAGE_PATTERN = /\.(?:avif|gif|jpe?g|png|webp)$/i;

/**
 * The workspace paths `generate_image` / `edit_image` saved, once each result
 * settles. The chat shows them from Files, so a Drive turn end mirrors them
 * even when no tool write or reply text names them.
 */
export function createMcpGeneratedImageExtractor() {
  const openImageToolIds = new Set<string>();
  const isImagePath = (path: string) => GENERATED_IMAGE_PATTERN.test(path);

  return {
    observe(env: EnvelopeLike): string[] {
      const content = env.content;
      if (!content || typeof content !== "object") return [];
      const c = content as Record<string, unknown>;
      const toolUseId = c.toolUseId;
      if (typeof toolUseId !== "string") return [];

      if (c.type === "tool_use") {
        const toolName = c.toolName;
        if (typeof toolName === "string" && GENERATE_IMAGE_TOOL_SUFFIXES.some((suffix) => toolName.endsWith(suffix))) {
          openImageToolIds.add(toolUseId);
        }
        return [];
      }

      if (c.type !== "tool_result") return [];
      if (!openImageToolIds.delete(toolUseId)) return [];
      if (c.isError === true) return [];

      const paths = new Set<string>();
      for (const result of parsedResultObjects(c.output)) {
        const images = Array.isArray(result.variants) ? (result.variants as unknown[]) : [result];
        for (const image of images) {
          if (!image || typeof image !== "object") continue;
          const record = image as Record<string, unknown>;
          const path =
            workspaceRelativePath(record.workspace_path, isImagePath) ?? workspaceRelativePath(record.url, isImagePath);
          if (path) paths.add(path);
        }
      }
      return [...paths];
    },
  };
}
