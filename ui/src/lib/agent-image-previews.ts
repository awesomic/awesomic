import type { AgentEventEnvelope } from "../api/agent-session";
import type { AgentSessionTimeline } from "./agent-session-timeline";
import type { AgentTranscriptRow } from "./agent-transcript-groups";
import {
  type ImagegenSingleImage,
  type ImagegenVariantsPayload,
  parseImagegenSingleImage,
  parseImagegenVariants,
} from "./imagegen-tool-result";
import { previewTypeForPath } from "./preview-type";
import { resolveWorkspaceFileLink } from "./workspace-link";

export interface ImageToolResultEntry {
  output: unknown;
  isError: boolean;
}

/**
 * Pairs persisted tool results with their tool-use envelope. Durable provider
 * replay may omit `parentId`, so `toolUseId` is the required fallback.
 */
export function buildImageToolResultMap(envelopes: readonly AgentEventEnvelope[]): Map<string, ImageToolResultEntry> {
  const results = new Map<string, ImageToolResultEntry>();
  const envelopeIdByToolUseId = new Map<string, string>();

  for (const envelope of envelopes) {
    if (envelope.content.type === "tool_use") {
      envelopeIdByToolUseId.set(envelope.content.toolUseId, envelope.id);
    }
  }
  for (const envelope of envelopes) {
    if (envelope.content.type !== "tool_result") continue;
    const toolEnvelopeId = envelope.parentId ?? envelopeIdByToolUseId.get(envelope.content.toolUseId);
    if (!toolEnvelopeId) continue;
    results.set(toolEnvelopeId, {
      output: envelope.content.output,
      isError: envelope.content.isError,
    });
  }

  return results;
}

const GENERATED_IMAGE_FALLBACK_DIRECTORY = "images/";
// Intentionally duplicated across the frontend/backend boundary: transcript
// results are untrusted UI input, and the focused suites pin both deny lists.
const GENERATED_IMAGE_DENIED_PATH_PREFIXES: readonly (readonly string[])[] = [
  ["references"],
  ["imports"],
  ["artifacts", "deploys"],
  ["node_modules"],
];

export type GeneratedImagePreview =
  | {
      id: string;
      kind: "variants";
      payload: ImagegenVariantsPayload;
      elapsedLabel: string | undefined;
      durationLabel: string | undefined;
      altText?: string | undefined;
    }
  | {
      id: string;
      kind: "single";
      payload: ImagegenSingleImage;
      elapsedLabel: string | undefined;
      durationLabel: string | undefined;
      altText?: string | undefined;
    };

export function buildAssistantImagePreviewMap(
  rows: readonly AgentTranscriptRow[],
  toolResults: ReadonlyMap<string, ImageToolResultEntry>,
  timeline: AgentSessionTimeline,
): Map<string, GeneratedImagePreview[]> {
  const previewsByAssistantId = new Map<string, GeneratedImagePreview[]>();
  let pending: GeneratedImagePreview[] = [];

  for (const row of rows) {
    if (row.kind === "activity") {
      pending = pending.concat(collectImagePreviews(row.envelopes, toolResults, timeline));
      continue;
    }

    const payload = row.envelope.content;
    if (payload.type === "message" && payload.role === "assistant" && pending.length > 0) {
      previewsByAssistantId.set(row.envelope.id, pending);
      pending = [];
      continue;
    }

    if (payload.type === "message" && payload.role === "user") {
      pending = [];
    }
  }

  return previewsByAssistantId;
}

export function getGeneratedImagePreview(
  envelope: AgentEventEnvelope,
  result: ImageToolResultEntry | undefined,
  timeline: AgentSessionTimeline,
): GeneratedImagePreview | null {
  const payload = envelope.content;
  if (payload.type !== "tool_use" || !isImageToolName(payload.toolName) || !result || result.isError) return null;
  const altText = imagePromptAltText(payload.input, payload.toolName);

  if (payload.toolName === "mcp__imagegen__generate_image") {
    const variants = parseImagegenVariants(result.output);
    if (variants) {
      return {
        id: envelope.id,
        kind: "variants",
        payload: variants,
        elapsedLabel: timeline.timeByEnvelopeId.get(envelope.id),
        durationLabel: timeline.toolDurationByEnvelopeId.get(envelope.id),
        ...(altText ? { altText } : {}),
      };
    }
  }

  const single = parseImagegenSingleImage(result.output);
  if (!single) return null;
  return {
    id: envelope.id,
    kind: "single",
    payload: single,
    elapsedLabel: timeline.timeByEnvelopeId.get(envelope.id),
    durationLabel: timeline.toolDurationByEnvelopeId.get(envelope.id),
    ...(altText ? { altText } : {}),
  };
}

function imagePromptAltText(input: unknown, toolName: string): string | undefined {
  if (!input || typeof input !== "object") return undefined;
  const record = input as Record<string, unknown>;
  const prompt = toolName === "mcp__imagegen__edit_image" ? record.instruction : record.prompt;
  if (typeof prompt !== "string") return undefined;
  const normalized = prompt.trim().replace(/\s+/g, " ");
  return normalized ? normalized.slice(0, 240) : undefined;
}

export function isImageToolName(toolName: string): boolean {
  return toolName === "mcp__imagegen__generate_image" || toolName === "mcp__imagegen__edit_image";
}

/**
 * Canonical workspace paths already represented by richer imagegen cards.
 * Assistant Markdown can use this set to suppress only exact duplicate
 * path-derived previews while retaining any distinct image links.
 */
export function getGeneratedImagePreviewWorkspacePaths(
  previews: readonly GeneratedImagePreview[],
): ReadonlySet<string> {
  const paths = new Set<string>();

  for (const preview of previews) {
    if (preview.kind === "single") {
      addImagePath(paths, preview.payload.path, preview.payload.url);
      continue;
    }

    for (const variant of preview.payload.variants) {
      addImagePath(paths, variant.path, variant.url);
    }
  }

  return paths;
}

/**
 * Exact workspace image paths proven by successful imagegen tool results in
 * the loaded session transcript. This is intentionally session-scoped: a
 * custom path from an old or compacted transcript fails closed to a file link.
 */
export function getImagegenToolResultWorkspacePaths(
  envelopes: readonly AgentEventEnvelope[],
  toolResults: ReadonlyMap<string, ImageToolResultEntry>,
): ReadonlySet<string> {
  const paths = new Set<string>();

  for (const envelope of envelopes) {
    const payload = envelope.content;
    if (payload.type !== "tool_use" || !isImageToolName(payload.toolName)) continue;

    const result = toolResults.get(envelope.id);
    if (!result || result.isError) continue;

    const variants = parseImagegenVariants(result.output);
    if (variants) {
      for (const variant of variants.variants) {
        addImagePath(paths, variant.path, variant.url, resolveRelativeImagegenResultWorkspacePath);
      }
      continue;
    }

    const single = parseImagegenSingleImage(result.output);
    if (single) addImagePath(paths, single.path, single.url, resolveRelativeImagegenResultWorkspacePath);
  }

  return paths;
}

/**
 * Imagegen owns the top-level `images/` workspace directory. Restricting the
 * path-only fallback to that boundary avoids auto-fetching arbitrary reference
 * images merely mentioned in prose.
 */
export function resolveGeneratedImageWorkspacePath(
  candidate: string,
  transcriptImagePaths: ReadonlySet<string> = EMPTY_GENERATED_IMAGE_PATHS,
): string | null {
  const normalizedPath = resolveImagegenResultWorkspacePath(candidate);
  if (!normalizedPath) return null;

  if (!normalizedPath.startsWith(GENERATED_IMAGE_FALLBACK_DIRECTORY) && !transcriptImagePaths.has(normalizedPath)) {
    return null;
  }

  return normalizedPath;
}

const EMPTY_GENERATED_IMAGE_PATHS: ReadonlySet<string> = new Set();

function resolveImagegenResultWorkspacePath(candidate: string): string | null {
  const relPath = resolveWorkspaceFileLink(candidate);
  if (!relPath) return null;

  const segments = relPath.split("/").filter((segment) => segment !== "" && segment !== ".");
  if (segments.length === 0 || segments.some((segment) => segment.startsWith("."))) return null;

  const normalizedPath = segments.join("/");
  if (isGeneratedImageDeniedPath(segments) || previewTypeForPath(normalizedPath) !== "image") {
    return null;
  }

  return normalizedPath;
}

function resolveRelativeImagegenResultWorkspacePath(candidate: string): string | null {
  try {
    if (decodeURIComponent(candidate.trim()).startsWith("/")) return null;
  } catch {
    return null;
  }
  return resolveImagegenResultWorkspacePath(candidate);
}

function isGeneratedImageDeniedPath(segments: readonly string[]): boolean {
  const normalizedSegments = segments.map((segment) => segment.toLowerCase());
  return GENERATED_IMAGE_DENIED_PATH_PREFIXES.some((prefix) =>
    prefix.every((segment, index) => normalizedSegments[index] === segment),
  );
}

function addImagePath(
  paths: Set<string>,
  preferredPath: string | undefined,
  fallbackUrl: string,
  resolveCandidate: (candidate: string) => string | null = resolveImagegenResultWorkspacePath,
): void {
  for (const candidate of [preferredPath, fallbackUrl]) {
    if (!candidate) continue;
    const relPath = resolveCandidate(candidate);
    if (!relPath) continue;
    paths.add(relPath);
    return;
  }
}

function collectImagePreviews(
  envelopes: readonly AgentEventEnvelope[],
  toolResults: ReadonlyMap<string, ImageToolResultEntry>,
  timeline: AgentSessionTimeline,
): GeneratedImagePreview[] {
  const previews: GeneratedImagePreview[] = [];
  for (const envelope of envelopes) {
    const preview = getGeneratedImagePreview(envelope, toolResults.get(envelope.id), timeline);
    if (preview) previews.push(preview);
  }
  return previews;
}
