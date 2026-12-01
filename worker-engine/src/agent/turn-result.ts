/**
 * Turn result: the "what did this turn make?" fact shown as a result card under
 * the agent's final reply.
 *
 * Pure rules live here; `turn-result-updater.ts` owns the database read/write
 * and the live side event. The result is stored on the reply's
 * `content.result` (JSONB, so no migration), read back by the transcript
 * projection, and rendered by the chat as a preview plus actions. The UI
 * mirrors the shape in `ui/src/api/turn-result.ts`.
 *
 * The result holds structured facts only (kind, main file, counts). Every word
 * the user reads on the card is composed by the UI from those facts.
 */

import { posix } from "node:path";
import {
  MAX_NEXT_STEPS,
  MAX_TURN_RESULT_FILES,
  NEXT_STEP_KINDS,
  NEXT_STEP_MAX_CHARS,
  type NextStep,
  TURN_RESULT_KINDS,
  TURN_RESULT_VERSION,
  type TurnResult,
  type TurnResultKind,
  type TurnResultWire,
} from "@/shared/types/turn-result.ts";

/** Named literal shared by the SSE side event and the UI listener. */
export const TURN_RESULT_EVENT_TYPE = "message_result";

/** A file this turn wrote, as stored on a `file_write` row. */
export interface TurnWrittenFile {
  path: string;
  mimeType: string;
  size: number;
}

const SLIDE_PATH_RE = /(?:^|\/)slides\/slide-(\d{2,3})\/index\.html$/i;
const HTML_RE = /\.html?$/i;
const IMAGE_RE = /\.(?:png|jpe?g|webp|gif|svg|avif)$/i;
const VIDEO_RE = /\.(?:mp4|webm|mov|m4v)$/i;
const DOCUMENT_RE = /\.(?:md|markdown|pdf)$/i;
const DOWNLOAD_RE = /\.(?:zip|pptx|docx|xlsx|csv)$/i;
const NOISE_SEGMENT_RE = /(?:^|\/)(?:node_modules|\.[^/]+)(?:\/|$)/;
/** Files skills write for their own use, never a deliverable. */
const SCRATCH_FILE_NAMES = new Set([
  "design.md",
  "brief.md",
  "content-strategy.md",
  "research.md",
  "readme.md",
  "agents.md",
  "claude.md",
  "somic-artifacts.json",
  "artifact.json",
]);

type WorkKind = "html" | "slide" | "video" | "image" | "document" | "download";

function workKind(path: string): WorkKind | null {
  if (NOISE_SEGMENT_RE.test(path)) return null;
  const name = posix.basename(path).toLowerCase();
  if (SCRATCH_FILE_NAMES.has(name)) return null;
  if (SLIDE_PATH_RE.test(path)) return "slide";
  if (HTML_RE.test(path)) return "html";
  if (VIDEO_RE.test(path)) return "video";
  if (IMAGE_RE.test(path)) return "image";
  if (DOCUMENT_RE.test(path)) return "document";
  if (DOWNLOAD_RE.test(path)) return "download";
  return null;
}

/** Shallowest path first, `index.html` before its siblings, then alphabetical: stable across runs. */
function byMainPriority(a: string, b: string): number {
  const depth = (path: string) => path.split("/").length;
  if (depth(a) !== depth(b)) return depth(a) - depth(b);
  const aIndex = posix.basename(a).toLowerCase() === "index.html" ? 0 : 1;
  const bIndex = posix.basename(b).toLowerCase() === "index.html" ? 0 : 1;
  if (aIndex !== bIndex) return aIndex - bIndex;
  return a.localeCompare(b);
}

function slideIndex(path: string): number {
  return Number(SLIDE_PATH_RE.exec(path)?.[1] ?? Number.MAX_SAFE_INTEGER);
}

/**
 * The result of one turn from the files it wrote, or null when it made nothing
 * the user could look at. Priority: site, slides, video, images, document,
 * download. Files of the other groups are counted in `extraFiles`, never
 * dropped silently.
 */
export function buildTurnResult(written: readonly TurnWrittenFile[]): TurnResult | null {
  const groups: Record<WorkKind, string[]> = { html: [], slide: [], video: [], image: [], document: [], download: [] };
  for (const path of new Set(written.map((file) => file.path))) {
    const kind = workKind(path);
    if (kind) groups[kind].push(path);
  }
  const total = Object.values(groups).reduce((sum, paths) => sum + paths.length, 0);
  if (total === 0) return null;

  const make = (kind: TurnResultKind, paths: string[], count?: number): TurnResult => {
    const main = paths[0] as string;
    const files = paths.slice(0, MAX_TURN_RESULT_FILES);
    return {
      v: TURN_RESULT_VERSION,
      kind,
      main: count !== undefined && count > 1 ? { path: main, count } : { path: main },
      files,
      extraFiles: Math.max(0, total - paths.length),
    };
  };

  if (groups.html.length > 0) {
    const pages = [...groups.html].sort(byMainPriority);
    // A site's own pictures are part of the site, not a separate deliverable.
    const siteImages = groups.image.length;
    const result = make("website", pages, pages.length);
    return { ...result, extraFiles: Math.max(0, result.extraFiles - siteImages) };
  }
  if (groups.slide.length > 0) {
    const slides = [...groups.slide].sort((a, b) => slideIndex(a) - slideIndex(b));
    // A deck's pictures belong to the deck.
    const result = make("slides", slides, slides.length);
    return { ...result, extraFiles: Math.max(0, result.extraFiles - groups.image.length) };
  }
  if (groups.video.length > 0) return make("video", [...groups.video].sort());
  if (groups.image.length > 1) return make("images", [...groups.image].sort(), groups.image.length);
  if (groups.image.length === 1) return make("image", groups.image);
  if (groups.document.length > 0) return make("document", [...groups.document].sort(byMainPriority));
  return make("file", [...groups.download].sort());
}

function isSafeRelativePath(path: unknown): path is string {
  return (
    typeof path === "string" &&
    path.length > 0 &&
    path.length <= 4_096 &&
    !path.startsWith("/") &&
    !path.includes("\\") &&
    !path.split("/").includes("..")
  );
}

/** The stored result in wire form (snake_case), for the REST transcript and the side event. */
export function turnResultToWire(result: TurnResult): TurnResultWire {
  const { extraFiles, ...rest } = result;
  return { ...rest, extra_files: extraFiles };
}

/** The stored result, when the content carries a usable one of a version this code reads. */
export function readTurnResult(content: unknown): TurnResult | null {
  if (!content || typeof content !== "object" || Array.isArray(content)) return null;
  const raw = (content as { result?: unknown }).result;
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const { v, kind, main, files, extraFiles, next } = raw as Record<string, unknown>;
  if (v !== TURN_RESULT_VERSION) return null;
  if (typeof kind !== "string" || !(TURN_RESULT_KINDS as readonly string[]).includes(kind)) return null;
  if (!main || typeof main !== "object") return null;
  const { path, count } = main as { path?: unknown; count?: unknown };
  if (!isSafeRelativePath(path)) return null;
  if (count !== undefined && !(typeof count === "number" && Number.isSafeInteger(count) && count > 1)) return null;
  if (!Array.isArray(files) || files.length > MAX_TURN_RESULT_FILES || !files.every(isSafeRelativePath)) return null;
  if (typeof extraFiles !== "number" || !Number.isSafeInteger(extraFiles) || extraFiles < 0) return null;
  // A malformed `next` costs only the chips, never the card.
  const steps = readNextSteps(next);
  return {
    v: TURN_RESULT_VERSION,
    kind: kind as TurnResultKind,
    main: count === undefined ? { path } : { path, count },
    files: files as string[],
    extraFiles,
    ...(steps ? { next: steps } : {}),
  };
}

function readNextSteps(raw: unknown): NextStep[] | null {
  if (!Array.isArray(raw) || raw.length === 0 || raw.length > MAX_NEXT_STEPS) return null;
  const steps: NextStep[] = [];
  for (const item of raw) {
    if (!item || typeof item !== "object") return null;
    const { text, kind } = item as { text?: unknown; kind?: unknown };
    if (typeof text !== "string" || !text.trim() || Array.from(text).length > NEXT_STEP_MAX_CHARS) return null;
    if (typeof kind !== "string" || !(NEXT_STEP_KINDS as readonly string[]).includes(kind)) return null;
    steps.push({ text, kind: kind as NextStep["kind"] });
  }
  return steps;
}
