import { FENCED_CODE_BLOCK } from "./markdown";
import { previewTypeForPath } from "./preview-type";

/**
 * Map a markdown link target the agent wrote in a chat message to a
 * workspace-relative path the cwd files API (`/agent/sessions/:id/files/<rel>`)
 * can serve — or `null` when the target is not a workspace file.
 *
 * Why this exists: the agent runs with `cwd = <artifacts-root>/<taskId>`
 * (see worker-engine `seedWorkspace`), so its summaries reference artifacts
 * with absolute container paths like
 *   /app/worker-engine/artifacts/<uuid>/slides/slide-01/index.html
 * The cwd boundary is the `artifacts/<uuid>/` segment — taskId is a UUID
 * (AGENTS.md § Non-negotiable implementation rules). Everything after it is the workspace-relative path the
 * UI's file API + preview pipeline understand. Links may also already be
 * relative (`slides/slide-01/index.html`), in which case they pass through.
 *
 * Returns `null` for external URLs, scheme-bearing targets (javascript:,
 * data:, mailto:, http(s) — handled separately by the chat renderer),
 * protocol-relative `//host`, in-page anchors, absolute paths outside the
 * task workspace, and anything that escapes the cwd via `..`.
 */

const UUID_PATH_SEGMENT = "[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}";
const PROJECT_ARTIFACTS_CWD_BOUNDARY = new RegExp(`(?:^|/)artifacts/projects/${UUID_PATH_SEGMENT}/(.+)$`, "i");
const LEGACY_ARTIFACTS_CWD_BOUNDARY = new RegExp(`(?:^|/)artifacts/${UUID_PATH_SEGMENT}/(.+)$`, "i");
// An absolute path up to and including the workspace root, wherever it sits in
// free text (`cd /vercel/sandbox/artifacts/projects/<id>/src && ls`).
const ABSOLUTE_WORKSPACE_ROOT = new RegExp(
  `(?<![^\\s'"\`=(:])(?:/[^\\s/'"\`;&|()<>]+)*/artifacts/(?:projects/)?${UUID_PATH_SEGMENT}(?![\\w-])`,
  "gi",
);
const SOURCE_POSITION_SUFFIX = /:\d+(?::\d+)?$/;
const ENCODED_PATH_SEPARATOR = /%(?:2f|5c)/i;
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

/**
 * Build the narrow compatibility probe list for legacy assistant image links
 * that mention only a basename. The clicked path always remains authoritative
 * and is probed first; known workspace paths are hints, never proof.
 */
export function buildWorkspaceImageProbeCandidates(path: string, knownPaths: readonly string[]): string[] {
  if (path.includes("/") || path.includes("\\") || previewTypeForPath(path) !== "image") return [path];

  const matches = [...new Set(knownPaths)].filter((knownPath) => knownPath.split("/").at(-1) === path);
  if (matches.length === 1) return matches[0] === path ? [path] : [path, matches[0] as string];
  if (matches.length > 1) return [path];
  return [path, `images/${path}`];
}

/**
 * The probe order for a plain chat-link click, first hit wins. A project is
 * shared by many chats, so a root `index.html` another chat wrote must not
 * answer a link to the `index.html` this reply delivered. The link resolves
 * against, in order: the one folder the reply named (`Files are in
 * reports/journeys/:` then `index.html`) — skipped when the reply named
 * several, since then the folder is a guess; the one file this chat wrote that
 * ends with the link's whole segments; the link as written; then the legacy
 * bare-image fallbacks over every known path. A link whose own path this chat
 * wrote, or that already sits under a folder the reply named, skips both
 * preferences: it names its own path. `chatWrittenPaths` is only this chat's
 * own writes: discovery lists other chats' files too, so it cannot say which
 * same-named file this chat delivered. Every entry is a probe, never proof the
 * file exists.
 */
export function buildChatLinkProbeCandidates(
  path: string,
  {
    chatWrittenPaths,
    knownPaths,
    replyFolders = [],
  }: {
    chatWrittenPaths: readonly string[];
    knownPaths: readonly string[];
    replyFolders?: readonly string[];
  },
): string[] {
  // A file this chat wrote at the link's own path, or a link already under a
  // folder the reply named, is the path the link means.
  if (chatWrittenPaths.includes(path) || replyFolders.some((folder) => path.startsWith(`${folder}/`))) {
    return buildWorkspaceImageProbeCandidates(path, knownPaths);
  }
  const inReplyFolder = replyFolders.length === 1 ? `${replyFolders[0]}/${path}` : null;
  const chatWritten = uniqueProjectPathEndingWith(path, chatWrittenPaths);
  return [
    ...new Set([
      ...(inReplyFolder ? [inReplyFolder] : []),
      ...(chatWritten ? [chatWritten] : []),
      ...buildWorkspaceImageProbeCandidates(path, knownPaths),
    ]),
  ];
}

/**
 * The one project file whose path ends with a link's whole segments, or null
 * when none or several do. Agents often link a file relative to the folder
 * their shell was in (`awesomic-flyer.jpg` for `flyers/awesomic-flyer.jpg`), and
 * a file a shell command wrote is in no transcript entry, so only the project's
 * file list can name it. Several matches are a guess, so they name none —
 * unless exactly one of them sits directly in a folder the reply itself named
 * (`Files are in deep-scripts/:` then `01-intro/SCRIPT.md`).
 */
export function uniqueProjectPathEndingWith(
  linkPath: string,
  projectPaths: readonly string[],
  replyFolders: readonly string[] = [],
): string | null {
  const suffix = `/${linkPath}`;
  const matches = new Set(projectPaths.filter((projectPath) => projectPath.endsWith(suffix)));
  if (matches.size === 1) return [...matches][0] as string;
  const inNamedFolder = new Set(
    replyFolders.map((folder) => `${folder}/${linkPath}`).filter((path) => matches.has(path)),
  );
  return inNamedFolder.size === 1 ? ([...inNamedFolder][0] as string) : null;
}

const REPLY_FOLDER_MENTION = /`([^`\n]+\/)`|\]\(\s*<?([^\s)>]+\/)>?\s*\)/g;

/**
 * The folders a reply names explicitly — an inline-code path or a link target
 * written with a trailing `/`, `./` or not — in reply order, each once. Fenced
 * code is not a mention. A reply link tries its one named folder before the path
 * as written; the project search also uses them to break a tie between same-named files.
 */
export function replyFolders(text: string): string[] {
  const folders = new Set<string>();
  for (const match of text.replace(FENCED_CODE_BLOCK, "").matchAll(REPLY_FOLDER_MENTION)) {
    const folder = resolveWorkspaceFolderTarget((match[1] ?? match[2] ?? "").replace(/^(?:\.\/)+/, ""));
    if (folder) folders.add(folder);
  }
  return [...folders];
}

/**
 * Display text with every absolute workspace root shortened to `.`, so an
 * activity row reads `cd ./src && ls` instead of the runtime's machine path
 * (`/vercel/sandbox/artifacts/projects/<id>/src`). Display only: commands and
 * paths the agent actually ran stay untouched in the expanded evidence.
 */
export function displayWorkspacePaths(text: string): string {
  return text.replace(ABSOLUTE_WORKSPACE_ROOT, ".");
}

export function resolveWorkspaceFileLink(href: string): string | null {
  const encodedTarget = href.trim();
  if (!encodedTarget) return null;

  let target: string;
  try {
    target = decodeURIComponent(encodedTarget);
  } catch {
    return null;
  }

  // Any scheme (http:, https:, mailto:, javascript:, data:, …) or a
  // protocol-relative / anchor / query target is not a workspace file.
  if (/^[a-z][a-z0-9+.-]*:/i.test(target)) return null;
  if (target.startsWith("//") || target.startsWith("#") || target.startsWith("?")) return null;

  let rel: string;
  if (target.startsWith("/")) {
    // Project workspaces use artifacts/projects/<project-id>/; legacy task
    // workspaces use artifacts/<task-id>/. Match the more specific project
    // root first so `projects/<id>` never leaks into the relative target.
    const match = PROJECT_ARTIFACTS_CWD_BOUNDARY.exec(target) ?? LEGACY_ARTIFACTS_CWD_BOUNDARY.exec(target);
    if (!match?.[1]) return null;
    rel = match[1];
  } else {
    rel = target;
  }

  rel = rel.replace(/^\.\//, "").replace(/^\/+/, "").trim();
  if (!rel || rel === "." || rel === "..") return null;
  if (rel.split("/").some((segment) => segment === ".." || PLATFORM_PATH_SEGMENTS.has(segment.toLowerCase()))) {
    return null;
  }
  return rel;
}

/**
 * The workspace paths a link target could name, most literal first: the path as
 * written, then the same path without a trailing `:line[:col]` position
 * (`Makefile:12` → `Makefile`). Which one is real is the project's file list's
 * call, not the file extension's — a caller keeps the first candidate that
 * exists.
 */
export function workspacePathCandidates(target: string): string[] {
  const trimmed = target.trim();
  const candidates = [resolveWorkspaceFileLink(trimmed)];
  const withoutPosition = trimmed.replace(SOURCE_POSITION_SUFFIX, "");
  if (withoutPosition !== trimmed) candidates.push(resolveWorkspaceFileLink(withoutPosition));
  return [...new Set(candidates.filter((path): path is string => path !== null))];
}

/**
 * An explicit folder target — a safe path written with a trailing `/`
 * (`AI Workshop/slides/`) — as the folder path, or null. Agents also write the
 * absolute container path of a folder; inside the task workspace it reads as
 * the same relative folder, and anywhere else it is not a workspace folder. A
 * slashless path is the project file list's call (`workspacePathCandidates`),
 * not this one's.
 */
export function resolveWorkspaceFolderTarget(href: string): string | null {
  const trimmed = href.trim();
  if (trimmed.startsWith("/") && !trimmed.startsWith("//")) {
    const match = PROJECT_ARTIFACTS_CWD_BOUNDARY.exec(trimmed) ?? LEGACY_ARTIFACTS_CWD_BOUNDARY.exec(trimmed);
    return match?.[1] ? resolveRelativeWorkspaceFolderTarget(match[1]) : null;
  }
  return resolveRelativeWorkspaceFolderTarget(trimmed);
}

function resolveRelativeWorkspaceFolderTarget(encodedTarget: string): string | null {
  if (
    !encodedTarget.endsWith("/") ||
    encodedTarget.startsWith("/") ||
    encodedTarget.includes("\\") ||
    ENCODED_PATH_SEPARATOR.test(encodedTarget) ||
    hasControlCharacter(encodedTarget)
  ) {
    return null;
  }

  let decodedTarget: string;
  try {
    decodedTarget = decodeURIComponent(encodedTarget);
  } catch {
    return null;
  }
  if (
    /^[a-z][a-z0-9+.-]*:/i.test(decodedTarget) ||
    decodedTarget.includes("\\") ||
    ENCODED_PATH_SEPARATOR.test(decodedTarget) ||
    hasControlCharacter(decodedTarget)
  ) {
    return null;
  }

  const path = decodedTarget.slice(0, -1);
  const segments = path.split("/");
  if (!path || segments.some((segment) => segment === "" || segment === "." || segment === "..")) return null;
  return path;
}

function hasControlCharacter(value: string): boolean {
  return [...value].some((character) => {
    const code = character.charCodeAt(0);
    return code <= 0x1f || code === 0x7f;
  });
}
