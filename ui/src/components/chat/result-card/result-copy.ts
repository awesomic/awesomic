import type { NextStep, TurnResult } from "../../../api/turn-result";
import { SANDBOX_ABSOLUTE_FILE_LINK } from "../../../lib/markdown";
import { resolveWorkspaceFileLink } from "../../../lib/workspace-link";

/**
 * Words and ownership rules for a turn's result card. The worker stores facts
 * only (kind, main file, counts); every word on the card is composed here.
 */

/** Kinds this card draws. Documents, plain files and video keep their file rows. */
const CARD_KINDS: ReadonlySet<TurnResult["kind"]> = new Set(["website", "slides", "image", "images"]);

export function drawsResultCard(result: TurnResult): boolean {
  return CARD_KINDS.has(result.kind);
}

export interface ResultCopy {
  title: string;
  detail: string;
}

function plural(count: number, one: string, many: string): string {
  return `${count} ${count === 1 ? one : many}`;
}

export function describeResult(result: TurnResult): ResultCopy {
  const fileName = result.main.path.split("/").pop() ?? result.main.path;
  switch (result.kind) {
    case "website":
      return {
        title: "Website",
        detail: result.main.count ? plural(result.main.count, "page", "pages") : fileName,
      };
    case "slides":
      return { title: "Presentation", detail: plural(result.main.count ?? 1, "slide", "slides") };
    case "images":
      return { title: "Images", detail: plural(result.main.count ?? result.files.length, "image", "images") };
    case "image":
      return { title: "Image", detail: fileName };
    case "video":
      return { title: "Video", detail: fileName };
    case "document":
      return { title: "Document", detail: fileName };
    case "file":
      return { title: "File", detail: fileName };
  }
}

/**
 * Whether a file row for `path` is replaced by the card: only files the card
 * itself shows, so everything else the turn wrote keeps its own row.
 */
export function resultShowsFile(result: TurnResult, path: string): boolean {
  if (!drawsResultCard(result)) return false;
  // A site or deck card previews its main page only; the other pages and slides keep their rows.
  if (result.kind === "website" || result.kind === "slides") return result.main.path === path;
  return result.main.path === path || result.files.includes(path);
}

/**
 * Pictures the reply already shows inline (a markdown image, or a generated
 * image card) would appear twice next to a card. Sites and slides always get
 * their card: only images are checked.
 */
export function replyAlreadyShowsResult(
  result: TurnResult,
  replyText: string,
  generatedImagePaths: ReadonlySet<string>,
): boolean {
  if (result.kind !== "image" && result.kind !== "images") return false;
  const drawn = embeddedImagePaths(replyText);
  return result.files.every((path) => generatedImagePaths.has(path) || drawn.has(path));
}

/**
 * The workspace paths the reply draws as markdown images. Code is shown as text, an image inside a link
 * renders as its label, and an address on another site is not a workspace file: none of those draw the
 * picture. A destination is resolved the way the reply renderer resolves it. The patterns stop at the next
 * bracket or parenthesis, like the renderer's, so an unclosed run of `![` cannot make them backtrack.
 */
export function embeddedImagePaths(replyText: string): ReadonlySet<string> {
  const prose = replyText
    .replace(/```[\s\S]*?```/g, " ")
    .replace(/`[^`\n]*`/g, " ")
    .replace(/\[[^[\]]*!\[[^[\]]*\]\([^()]*\)[^[\]]*\]\([^()]*\)/g, " ");
  const paths = new Set<string>();
  for (const match of prose.matchAll(
    /!\[[^[\]]*\]\((?:<([^<>\n]{1,2048})>|([^()\s]+))(?:\s+(?:"[^"]*"|'[^']*'))?\)/g,
  )) {
    // OpenAI models write `sandbox:/abs/path`; the renderer reads that as the path it names.
    const path = resolveWorkspaceFileLink((match[1] ?? match[2] ?? "").replace(SANDBOX_ABSOLUTE_FILE_LINK, ""));
    if (path) paths.add(path);
  }
  return paths;
}

/**
 * The text a next-step button puts in the message box. A keep-going step is the
 * start of a sentence the user finishes; a new direction asks for a second
 * version, so the first one stays.
 */
export function nextStepPrompt(step: NextStep): string {
  return step.kind === "new_direction"
    ? `Make a second version and keep the current one: ${step.text}`
    : `${step.text} `;
}
