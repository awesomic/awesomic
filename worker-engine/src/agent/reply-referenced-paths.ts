/**
 * The project files an assistant reply shows or links: the targets of its
 * Markdown `![alt](path)` images and `[text](path)` links, as the project-relative
 * paths the chat asks the Files API for.
 *
 * A turn end mirrors these paths into Files with the turn's own edits. A file
 * a shell command wrote (a screenshot, a rendered chart) is otherwise found
 * only by the whole-project listing, which stops at its caps in a large
 * project, and the reply's image then never loads and its link 404s.
 *
 * The rules mirror the chat's `resolveWorkspaceFileLink` and
 * `workspacePathCandidates` (`ui/src/lib/workspace-link.ts`): a relative path,
 * or an absolute one under `artifacts/projects/<id>/` (or a legacy
 * `artifacts/<id>/`), never a URL, an anchor, a `..` escape, a folder, or a
 * platform folder. A `:line[:col]` suffix adds the path without it. Code
 * (fenced blocks and inline spans) is not a link and is skipped. The turn end
 * keeps only paths the Drive holds as files under exactly that name
 * (`presentDriveFiles`), so a wrong guess here never reaches Files.
 */

import type { AgentEventEnvelope } from "@/shared/types/events.ts";

const UUID_PATH_SEGMENT = "[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}";
const PROJECT_ARTIFACTS_CWD_BOUNDARY = new RegExp(`(?:^|/)artifacts/projects/${UUID_PATH_SEGMENT}/(.+)$`, "i");
const LEGACY_ARTIFACTS_CWD_BOUNDARY = new RegExp(`(?:^|/)artifacts/${UUID_PATH_SEGMENT}/(.+)$`, "i");
const SOURCE_POSITION_SUFFIX = /:\d+(?::\d+)?$/;
/** `[text](target)` or `![alt](target "title")`; the target may be wrapped in `<…>` when it holds spaces. */
const MARKDOWN_LINK_TARGET = /!?\[[^\]\n]*\]\(\s*(?:<([^>\n]+)>|([^\s)]+))(?:\s+(?:"[^"\n]*"|'[^'\n]*'))?\s*\)/g;
/** Fenced code blocks, then inline code spans: their brackets are code, not links. */
const MARKDOWN_CODE = /(^|\n)(`{3,}|~{3,})[^\n]*\n[\s\S]*?(?:\n\2[^\n]*(?=\n|$)|$)|`+[^`\n]*`+/g;
const PLATFORM_PATH_SEGMENTS = new Set([
  ".claude",
  ".codex",
  ".codex-home",
  ".context",
  ".opencode",
  ".somic-agent-children",
  ".somic-agent-turns",
  ".somic-app-runtimes",
  ".somic-chat-contexts",
  ".somic-chat-contexts-v2",
  ".somic-chat-contexts-v3",
]);
/** One reply's links past this many are not read; each adds at most two paths (with and without `:line`). */
export const MAX_REPLY_REFERENCED_PATHS = 50;

function resolveReplyFileTarget(rawTarget: string): string | null {
  const encoded = rawTarget.trim();
  if (!encoded) return null;
  let target: string;
  try {
    target = decodeURIComponent(encoded);
  } catch {
    return null;
  }
  if (/^[a-z][a-z0-9+.-]*:/i.test(target)) return null;
  if (target.startsWith("//") || target.startsWith("#") || target.startsWith("?")) return null;
  let rel = target;
  if (target.startsWith("/")) {
    const match = PROJECT_ARTIFACTS_CWD_BOUNDARY.exec(target) ?? LEGACY_ARTIFACTS_CWD_BOUNDARY.exec(target);
    if (!match?.[1]) return null;
    rel = match[1];
  }
  rel = rel.replace(/^\.\//, "").replace(/^\/+/, "").trim();
  if (!rel || rel === "." || rel === ".." || rel.endsWith("/")) return null;
  if (rel.split("/").some((segment) => segment === ".." || PLATFORM_PATH_SEGMENTS.has(segment.toLowerCase()))) {
    return null;
  }
  return rel;
}

/** Project-relative file paths the reply's Markdown images and links point at, in order, each once. */
export function replyReferencedWorkspacePaths(text: string): string[] {
  const paths = new Set<string>();
  let links = 0;
  for (const match of text.replace(MARKDOWN_CODE, "$1").matchAll(MARKDOWN_LINK_TARGET)) {
    if (links++ >= MAX_REPLY_REFERENCED_PATHS) break;
    const target = (match[1] ?? match[2] ?? "").trim();
    const withoutPosition = target.replace(SOURCE_POSITION_SUFFIX, "");
    for (const candidate of withoutPosition === target ? [target] : [target, withoutPosition]) {
      const path = resolveReplyFileTarget(candidate);
      if (path) paths.add(path);
    }
  }
  return [...paths];
}

/** The paths an assistant reply event shows or links; nothing for any other event. */
export function replyReferencedWorkspacePathsOfEvent(env: AgentEventEnvelope): string[] {
  if (env.role !== "assistant" || env.message_type !== "message") return [];
  const text = (env.content as { text?: unknown }).text;
  return typeof text === "string" ? replyReferencedWorkspacePaths(text) : [];
}
