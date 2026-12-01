import { closeSync, existsSync, readdirSync } from "node:fs";
import { realpath } from "node:fs/promises";
import { extname, isAbsolute, join, normalize, relative, resolve, sep } from "node:path";
import { openRegularFileBelow } from "@/api/lib/descriptor-bound-file.ts";
import { agentCwdPlatformPathDecision } from "@/api/routes/agent-cwd-platform-path-policy.ts";
import { sandboxCspFor, topLevelPageHeaders } from "@/api/routes/sandbox-csp.ts";

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const TASK_PREVIEW_PATH_RE = new RegExp(`^task-previews/(${UUID_RE.source.slice(1, -1)})\\.jpg$`, "i");

export function artifactStaticHeaders(options: {
  /** The request being answered; a top-level page visit gets the download rule of `topLevelPageHeaders`. */
  request: Request;
  contentType: string | null;
  cacheControl: string;
  contentLength?: number;
  /**
   * The file belongs to an owner/admin Trends live preview (`gallery-preview/`).
   * Its page runs in a `sandbox="allow-scripts"` iframe under the sandbox CSP,
   * so it has an opaque origin and every `fetch`, module script or font it
   * loads beside it is cross-origin; without this header the browser refuses
   * those bytes. The token in the path is the access check, not the origin.
   */
  anyOriginMayRead?: boolean;
}): Headers {
  const headers = new Headers({
    "Cache-Control": options.cacheControl,
    "X-Content-Type-Options": "nosniff",
  });
  if (options.contentType) headers.set("Content-Type", options.contentType);
  if (options.contentLength !== undefined) headers.set("Content-Length", String(options.contentLength));
  const csp = sandboxCspFor(options.contentType);
  if (csp) headers.set("Content-Security-Policy", csp);
  for (const [name, value] of Object.entries(topLevelPageHeaders(options.request, options.contentType))) {
    headers.set(name, value);
  }
  if (options.anyOriginMayRead) headers.set("Access-Control-Allow-Origin", "*");
  return headers;
}

export function resolveArtifactPath(artifactsDir: string, relPath: string): string | null {
  if (relPath.includes("..") || relPath.includes("\0")) return null;
  const filePath = normalize(resolve(artifactsDir, relPath));
  const root = artifactsDir.endsWith(sep) ? artifactsDir : artifactsDir + sep;
  if (filePath !== artifactsDir && !filePath.startsWith(root)) return null;
  return filePath;
}

export function getArtifactRootId(relPath: string): string | null {
  const [root] = relPath.split("/", 1);
  return root && UUID_RE.test(root) ? root : null;
}

export type ArtifactRootFile =
  | { kind: "not_below_root" }
  | { kind: "forbidden" }
  | { kind: "not_found" }
  /** `fd` is the caller's: stream it (`streamOpenedFile`) or close it. */
  | { kind: "found"; fd: number; size: number };

/**
 * A legacy task-mode chat works in `artifacts/<taskId>` (`resolveTaskWorkspacePath`),
 * the very folder this route serves under the task id, so a file below a UUID
 * root is opened the way the session Files route opens one: neither the
 * requested path nor its canonical target may name platform state (provider
 * logins and transcripts included), the target stays inside that root, the
 * bytes come from a descriptor opened along that target without following a
 * link, and a file with a second hard link is refused, since `realpath` cannot
 * tell that an ordinary name shares its bytes with protected state.
 */
export async function openArtifactRootFile(artifactsDir: string, filePath: string): Promise<ArtifactRootFile> {
  const rootId = getArtifactRootId(relative(artifactsDir, filePath).split(sep).join("/"));
  if (!rootId) return { kind: "not_below_root" };
  const root = join(artifactsDir, rootId);
  const requestedPath = relative(root, filePath);
  let resolvedPath: string;
  try {
    resolvedPath = relative(await realpath(root), await realpath(filePath));
  } catch (error) {
    return isMissingPathError(error) ? { kind: "not_found" } : { kind: "forbidden" };
  }
  if (resolvedPath === ".." || resolvedPath.startsWith(`..${sep}`) || isAbsolute(resolvedPath)) {
    return { kind: "forbidden" };
  }
  const decision = agentCwdPlatformPathDecision({
    operation: "read",
    requestedPath,
    resolvedPath,
    ownChatContextSlug: null,
  });
  if (decision === "deny") return { kind: "forbidden" };
  // The root itself is a folder, never a file this route serves.
  if (!resolvedPath) return { kind: "not_found" };
  let opened: Awaited<ReturnType<typeof openRegularFileBelow>>;
  try {
    opened = await openRegularFileBelow(root, resolvedPath);
  } catch (error) {
    if (isMissingPathError(error)) return { kind: "not_found" };
    throw error;
  }
  if (!opened) return { kind: "not_found" };
  if (opened.nlink > 1) {
    closeSync(opened.fd);
    return { kind: "forbidden" };
  }
  return { kind: "found", fd: opened.fd, size: opened.size };
}

function isMissingPathError(error: unknown): boolean {
  const code = error && typeof error === "object" && "code" in error ? error.code : null;
  return code === "ENOENT" || code === "ENOTDIR";
}

export function isGalleryArtifactPath(relPath: string): boolean {
  return relPath === "gallery" || relPath.startsWith("gallery/");
}

/** Exact, private task-preview shape. Anything else under this prefix is rejected by the auth gate. */
export function getTaskPreviewTaskId(relPath: string): string | null {
  return TASK_PREVIEW_PATH_RE.exec(relPath)?.[1] ?? null;
}

export function isTaskPreviewArtifactPath(relPath: string): boolean {
  return relPath === "task-previews" || relPath.startsWith("task-previews/");
}

export type ArtifactLookup =
  | { kind: "found"; filePath: string; file: ReturnType<typeof Bun.file>; stripped: boolean }
  | { kind: "forbidden" }
  | { kind: "not_found" };

export function shouldServeDeckTokensFallback(artifactsDir: string, relPath: string): boolean {
  let decodedRel: string;
  try {
    decodedRel = decodeURIComponent(relPath);
  } catch {
    return false;
  }
  const [runId, fileName, extra] = decodedRel.split("/");
  if (!runId || fileName !== "deck-tokens.css" || extra !== undefined) return false;
  if (!resolveArtifactPath(artifactsDir, decodedRel)) return false;

  const runDir = resolveArtifactPath(artifactsDir, runId);
  if (!runDir || !existsSync(runDir)) return false;
  return readdirSync(runDir, { withFileTypes: true }).some(
    (entry) => entry.isDirectory() && /^ui_design_presentations_p_slide_\d{2}$/.test(entry.name),
  );
}

/**
 * Bun before 1.4 matches the extension case-sensitively, so `Logo.SVG` would be
 * served as `application/octet-stream` and, under nosniff, never render. Type
 * the file by its lowercased extension from Bun's own table.
 */
export function artifactFile(filePath: string): ReturnType<typeof Bun.file> {
  const extension = extname(filePath);
  const lowered = extension.toLowerCase();
  if (lowered === extension) return Bun.file(filePath);
  return Bun.file(filePath, { type: Bun.file(`file${lowered}`).type });
}

export async function resolveArtifactFileWithFallback(artifactsDir: string, relPath: string): Promise<ArtifactLookup> {
  let decodedRel: string;
  try {
    decodedRel = decodeURIComponent(relPath);
  } catch {
    return { kind: "forbidden" };
  }
  const primary = resolveArtifactPath(artifactsDir, decodedRel);
  if (!primary) return { kind: "forbidden" };
  const file = artifactFile(primary);
  if (await file.exists()) return { kind: "found", filePath: primary, file, stripped: false };
  if (!/\s/.test(decodedRel)) return { kind: "not_found" };
  const fallbackRel = decodedRel.replace(/\s+/g, "");
  if (fallbackRel === decodedRel) return { kind: "not_found" };
  const fallback = resolveArtifactPath(artifactsDir, fallbackRel);
  if (!fallback) return { kind: "not_found" };
  const fallbackFile = artifactFile(fallback);
  if (!(await fallbackFile.exists())) return { kind: "not_found" };
  return { kind: "found", filePath: fallback, file: fallbackFile, stripped: true };
}
