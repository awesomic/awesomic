import { randomUUID } from "node:crypto";
import { readFile, realpath, rename, stat, writeFile } from "node:fs/promises";
import { isAbsolute, join, relative, sep } from "node:path";
import { isGeneratedVideoPath } from "@/monitoring/mcp-generated-video-extractor.ts";
import { createLogger } from "@/shared/logger.ts";
import { ARTIFACT_MANIFEST_FILE, resolveWorkspacePlatformFilePath } from "./workspace-platform-files.ts";

const log = createLogger("video-artifact-manifest");

const manifestWriteQueueByPath = new Map<string, Promise<void>>();

/** One video the imagegen MCP server produced during this turn. */
export interface GeneratedVideoArtifact {
  /** Workspace-relative path, as the tool reported it (for example `videos/clip.mp4`). */
  workspacePath: string;
  /** Display label for the file card. */
  label: string;
}

export type VideoArtifactRegistration = "registered" | "already_registered" | "missing_file" | "not_a_video";

interface ArtifactManifestDownload {
  type: "download";
  path: string;
  label: string;
  mimeType: "video/mp4";
}

function parseManifest(raw: string): Record<string, unknown> {
  const parsed = JSON.parse(raw) as unknown;
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error("Existing artifact manifest must be a JSON object");
  }
  const manifest = parsed as Record<string, unknown>;
  if (manifest.downloads !== undefined && !Array.isArray(manifest.downloads)) {
    throw new Error("Existing artifact manifest downloads must be an array");
  }
  return manifest;
}

function isPathContained(root: string, candidate: string): boolean {
  const relativePath = relative(root, candidate);
  return (
    relativePath === "" || (!isAbsolute(relativePath) && relativePath !== ".." && !relativePath.startsWith(`..${sep}`))
  );
}

/**
 * Re-derive the reported path against the settled workspace. It arrived over
 * the provider transcript, so this is its owning boundary: a path that escapes
 * the workspace, or names bytes the turn did not actually land, never reaches
 * a manifest.
 */
async function settledVideoPath(workspaceCwd: string, workspacePath: string): Promise<string | null> {
  const workspaceRoot = await realpath(workspaceCwd);
  const candidate = join(workspaceRoot, workspacePath);
  if (!isPathContained(workspaceRoot, candidate)) return null;
  let resolved: string;
  try {
    resolved = await realpath(candidate);
  } catch {
    return null;
  }
  if (!isPathContained(workspaceRoot, resolved)) return null;
  const stats = await stat(resolved).catch(() => null);
  if (!stats?.isFile() || stats.size <= 0) return null;
  return relative(workspaceRoot, resolved).split(sep).join("/");
}

async function writeVideoArtifactDownload(
  manifestPath: string,
  download: ArtifactManifestDownload,
): Promise<VideoArtifactRegistration> {
  let manifest: Record<string, unknown> = {};
  try {
    manifest = parseManifest(await readFile(manifestPath, "utf8"));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }

  const downloads = (manifest.downloads as unknown[] | undefined) ?? [];
  const alreadyRegistered = downloads.some(
    (entry) =>
      entry !== null &&
      typeof entry === "object" &&
      !Array.isArray(entry) &&
      (entry as Record<string, unknown>).path === download.path,
  );
  if (alreadyRegistered) return "already_registered";

  const nextManifest = { ...manifest, downloads: [...downloads, download] };
  const temporaryPath = `${manifestPath}.${randomUUID()}.tmp`;
  await writeFile(temporaryPath, `${JSON.stringify(nextManifest, null, 2)}\n`, "utf8");
  await rename(temporaryPath, manifestPath);
  return "registered";
}

/**
 * Register a generated video with the artifact-discovery API so it surfaces as
 * a file card. `.mp4` is never auto-discovered, so this entry is the only thing
 * that makes the video visible — which is exactly why it must land in the
 * ORDERING chat's manifest. `resolveWorkspacePlatformFilePath` owns that
 * placement: with a chat context it writes the chat-private manifest, and a
 * legacy task workspace keeps the workspace-root manifest it always used.
 *
 * Writing the project-root manifest for a chat-context turn is what put a
 * generated video in a sibling chat that never asked for it: every chat of one
 * project shares that file, and `artifact-discovery` drops it for any chat that
 * owns a scoped manifest — so the ordering chat saw nothing and the sibling saw
 * a stray card.
 */
export async function registerVideoArtifactDownload(
  workspaceCwd: string,
  video: GeneratedVideoArtifact,
  chatContextRoot?: string | null,
  mirroredPaths?: ReadonlySet<string>,
): Promise<VideoArtifactRegistration> {
  // A Drive turn's project tree settles into Files, not into this host folder
  // (empty, or a frozen copy), so the paths the turn mirrored are its proof.
  const downloadPath = mirroredPaths
    ? mirroredPaths.has(video.workspacePath)
      ? video.workspacePath
      : null
    : await settledVideoPath(workspaceCwd, video.workspacePath);
  if (!downloadPath) return "missing_file";
  // The entry below is stamped `video/mp4`. Judge the path it will name — the
  // resolved file, so a `.mp4` symlink to `.env` is refused too — never only
  // what the transcript called it.
  if (!isGeneratedVideoPath(downloadPath)) return "not_a_video";

  const manifestPath = resolveWorkspacePlatformFilePath(workspaceCwd, ARTIFACT_MANIFEST_FILE, chatContextRoot);
  const download: ArtifactManifestDownload = {
    type: "download",
    path: downloadPath,
    label: video.label,
    mimeType: "video/mp4",
  };

  const previousWrite = manifestWriteQueueByPath.get(manifestPath) ?? Promise.resolve();
  let outcome: VideoArtifactRegistration = "registered";
  const currentWrite = previousWrite
    .catch(() => undefined)
    .then(async () => {
      outcome = await writeVideoArtifactDownload(manifestPath, download);
    });
  manifestWriteQueueByPath.set(manifestPath, currentWrite);

  try {
    await currentWrite;
    return outcome;
  } finally {
    if (manifestWriteQueueByPath.get(manifestPath) === currentWrite) {
      manifestWriteQueueByPath.delete(manifestPath);
    }
  }
}

/**
 * Register a turn's generated videos as file cards on the ordering chat.
 * Best effort: a manifest write must never fail a turn whose video the user can
 * already see in the project, so every outcome is logged and swallowed.
 */
export async function registerGeneratedVideoDownloads(input: {
  sessionId: string;
  workspaceCwd: string;
  chatContextRoot: string | null | undefined;
  videos: readonly GeneratedVideoArtifact[];
  /** A Drive turn: the paths its settlement mirrored into Files. */
  mirroredPaths?: ReadonlySet<string>;
}): Promise<void> {
  for (const video of input.videos) {
    try {
      const outcome = await registerVideoArtifactDownload(
        input.workspaceCwd,
        { workspacePath: video.workspacePath, label: video.label },
        input.chatContextRoot,
        input.mirroredPaths,
      );
      if (outcome === "registered" || outcome === "already_registered") continue;
      log.warn("generated video not registered in the chat artifact manifest", {
        session_id: input.sessionId,
        outcome,
      });
    } catch (err) {
      log.warn("generated video artifact registration failed", {
        session_id: input.sessionId,
        error: String(err),
      });
    }
  }
}
