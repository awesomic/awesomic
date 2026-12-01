import { createHash } from "node:crypto";
import { closeSync, fstatSync } from "node:fs";
import { basename, posix } from "node:path";
import type { RuntimeBackendKind } from "@/runtime/runtime-wire.ts";
import type { FileWritePayload } from "@/shared/types/events.ts";
import { openExistingDirectoryPathAt, statEnumeratedRegularFileAt } from "./directory-fd.ts";
import { type DescriptorBoundWorkspaceFile, detectMime, normalizeWorkspaceEventPath } from "./workspace.ts";

export interface TurnTouchedFile {
  path: string;
  deleted: boolean;
  kind?: "file" | "directory";
  /**
   * sha256 of the bytes each of this turn's tool writes left at the path, in
   * order; null for a write whose bytes the tool input does not carry (an
   * edit). Absent when no tool write was seen. The project Drive turn uses it
   * to tell whether another chat saved over this chat's write.
   */
  writtenSha256?: readonly (string | null)[];
  /**
   * sha256 of the bytes each of those writes replaced, aligned with
   * `writtenSha256`; null when the tool did not report them. Absent when no
   * write reported them. The project Drive turn uses it to tell whether this
   * chat saved over another writer's change.
   */
  replacedSha256?: readonly (string | null)[];
}

export interface TurnTouchedFileTracker {
  /** Records the file and returns its project path, or null when it is outside the project. */
  observe(file: TurnTouchedFile): string | null;
  snapshot(): TurnTouchedFile[];
}

export interface WorkspacePullTouchedFiles {
  changedPaths: readonly string[];
  deletedPaths: readonly string[];
  deletedDirectoryPaths?: readonly string[];
  changedDirectoryPaths?: readonly string[];
}

export type WorkspacePullAuthority =
  | { status: "completed"; result: WorkspacePullTouchedFiles; deletionsAuthoritative: boolean }
  | { status: "failed"; result?: WorkspacePullTouchedFiles }
  | { status: "not-required" };

export function workspacePullAuthorityFromResult(
  pullRequired: boolean,
  result: (WorkspacePullTouchedFiles & { completion: "completed" | "incomplete" }) | null,
  deletionsAuthoritative = true,
): WorkspacePullAuthority {
  if (!pullRequired) return { status: "not-required" };
  if (!result) return { status: "failed" };
  const authorityResult: WorkspacePullTouchedFiles = {
    changedPaths: result.changedPaths,
    deletedPaths: result.deletedPaths,
    ...(result.deletedDirectoryPaths ? { deletedDirectoryPaths: result.deletedDirectoryPaths } : {}),
    ...(result.changedDirectoryPaths ? { changedDirectoryPaths: result.changedDirectoryPaths } : {}),
  };
  if (result.completion === "completed") {
    return { status: "completed", result: authorityResult, deletionsAuthoritative };
  }
  return { status: "failed", result: authorityResult };
}

export interface ResolvedTurnTouchedFiles {
  files: DescriptorBoundWorkspaceFile[];
  deletedPaths: Set<string>;
  skippedFiles: Array<{ path: string; reason: string }>;
}

const NATIVE_WORKSPACE_MUTATION_PATH_FIELDS = {
  Write: "file_path",
  Edit: "file_path",
  MultiEdit: "file_path",
  NotebookEdit: "notebook_path",
  // Cursor normalizes its write tool as `writeToolCall` and carries the exact
  // workspace path under `path`. Keeping this in the same closed mutation map
  // lets failed Cursor turns preserve a completed write without treating reads
  // or shell calls as file authority.
  writeToolCall: "path",
  // Cursor's in-place edit. Its result reports the whole file before and
  // after the edit, so the Drive overwrite notice can tell whose bytes won.
  editToolCall: "path",
  // OpenCode's built-in write and edit tools (Kimi and other OpenCode models).
  write: "filePath",
  edit: "filePath",
} as const;

/** Tools whose input carries the whole new file, so its bytes are known. */
const NATIVE_WHOLE_FILE_CONTENT_FIELDS = { Write: "content", write: "content" } as const;

/** sha256 of the bytes a whole-file write leaves; null when the tool input does not carry them. */
export function workspaceWriteSha256FromToolUse(toolName: string, input: unknown): string | null {
  const field = NATIVE_WHOLE_FILE_CONTENT_FIELDS[toolName as keyof typeof NATIVE_WHOLE_FILE_CONTENT_FIELDS];
  if (!field || !input || typeof input !== "object" || Array.isArray(input)) return null;
  const value = (input as Record<string, unknown>)[field];
  return typeof value === "string" ? sha256Hex(value) : null;
}

const sha256Hex = (text: string) => createHash("sha256").update(text, "utf8").digest("hex");

/** Byte size of the file a whole-file write leaves; null when the tool input does not carry it. */
function workspaceWriteSizeFromToolUse(toolName: string, input: unknown): number | null {
  const field = NATIVE_WHOLE_FILE_CONTENT_FIELDS[toolName as keyof typeof NATIVE_WHOLE_FILE_CONTENT_FIELDS];
  if (!field || !input || typeof input !== "object" || Array.isArray(input)) return null;
  const value = (input as Record<string, unknown>)[field];
  return typeof value === "string" ? Buffer.byteLength(value, "utf8") : null;
}

/**
 * The bytes a write left and replaced, from its successful tool result. Cursor
 * reports both whole files (`afterFullFileContent`, `beforeFullFileContent`)
 * for its write and edit tools; any other result yields nulls.
 */
export function workspaceWriteShasFromToolResult(output: unknown): {
  writtenSha256: string | null;
  replacedSha256: string | null;
  writtenSize: number | null;
} {
  const success =
    output && typeof output === "object" && !Array.isArray(output)
      ? (output as Record<string, unknown>).success
      : undefined;
  const record =
    success && typeof success === "object" && !Array.isArray(success) ? (success as Record<string, unknown>) : {};
  const after = record.afterFullFileContent;
  const before = record.beforeFullFileContent;
  return {
    writtenSha256: typeof after === "string" ? sha256Hex(after) : null,
    replacedSha256: typeof before === "string" ? sha256Hex(before) : null,
    writtenSize: typeof after === "string" ? Buffer.byteLength(after, "utf8") : null,
  };
}

/**
 * Recovers the final target of a provider-native file mutation. This is the
 * durable-sync fallback when an atomic write produces only a temporary-file
 * watcher event before the provider stream settles.
 */
export function workspaceMutationPathFromToolUse(toolName: string, input: unknown): string | null {
  const field = NATIVE_WORKSPACE_MUTATION_PATH_FIELDS[toolName as keyof typeof NATIVE_WORKSPACE_MUTATION_PATH_FIELDS];
  if (!field || !input || typeof input !== "object" || Array.isArray(input)) return null;
  const value = (input as Record<string, unknown>)[field];
  return typeof value === "string" && value.trim() ? value : null;
}

/**
 * What a write tool's `tool_use` leaves for its matching `tool_result`.
 *
 * The two halves of one write arrive as separate events, so the path and the
 * bytes the input carried have to wait for the result that says the write
 * succeeded. Read once here rather than at the two call sites, so a tool added
 * to the closed map above is understood the same way by both.
 */
export interface TurnWriteToolMutation {
  readonly path: string;
  readonly writtenSha256: string | null;
  readonly writtenSize: number | null;
}

/** The record to hold until this tool's result arrives, or null for a non-write tool. */
export function turnWriteToolMutationFromToolUse(toolName: string, input: unknown): TurnWriteToolMutation | null {
  const path = workspaceMutationPathFromToolUse(toolName, input);
  if (!path) return null;
  return {
    path,
    writtenSha256: workspaceWriteSha256FromToolUse(toolName, input),
    writtenSize: workspaceWriteSizeFromToolUse(toolName, input),
  };
}

/**
 * Whether the host folder watcher sees this turn's writes while it runs. Only a
 * host turn writes into the watched host folder; a Vercel or runner (DigitalOcean,
 * cloud runner) turn writes on its VM, and the host folder gets those bytes from the
 * end-of-turn pull, after the watcher has stopped. Those turns' file cards come
 * from their own write tools (`ownWriteFileEvent`). Names the one backend it
 * admits, so a new backend reports through its own writes.
 */
export function hostWatcherSeesTurnWrites(backend: RuntimeBackendKind): boolean {
  return backend === "host";
}

/**
 * The file card the chat shows for a file this turn's own write tool saved.
 *
 * Only for a turn running with the host watcher off — a Vercel Sandbox or
 * project-VM turn. There, nothing else reports the write in time: the bytes
 * reach the host through the end-of-turn pull, after the reply that names the
 * file, so the card, the preview and the link in the reply would all arrive
 * too late or not at all. A turn the watcher covers already gets the event from
 * the watcher, and emitting here too would show the file twice.
 *
 * `projectPath` is what the touched-file tracker recorded, so a path outside the
 * project is already gone by the time this is asked. Size is whatever the write
 * reported: an `Edit` carries no whole file, and the card leaves an unknown size
 * out rather than printing `0 B`.
 */
export function ownWriteFileEvent(input: {
  projectPath: string | null;
  mutation: TurnWriteToolMutation;
  resultWrittenSize: number | null;
  watcherCoversWorkspace: boolean;
  subagentId?: string | null;
  /** The sub-agent worked in an isolated throwaway copy (set by the runner, not the provider). */
  isolatedWorkspace?: boolean;
}): FileWritePayload | null {
  if (!input.projectPath || input.watcherCoversWorkspace) return null;
  return {
    type: "file_write",
    path: input.projectPath,
    size: input.resultWrittenSize ?? input.mutation.writtenSize ?? 0,
    mimeType: detectMime(input.projectPath),
    deletedAt: null,
    ...(input.subagentId ? { subagentId: input.subagentId } : {}),
    ...(input.subagentId && input.isolatedWorkspace ? { isolatedWorkspace: true } : {}),
  };
}

/**
 * A path the provider reported absolutely under its own working root (a remote
 * VM's project folder, e.g. Cursor's `/vercel/sandbox/artifacts/projects/<id>/a.html`),
 * re-expressed relative to that root. Any other path is returned unchanged.
 */
function providerRelativePath(providerCwd: string | undefined, rawPath: string): string {
  const trimmed = rawPath.trim();
  if (!providerCwd || !posix.isAbsolute(trimmed)) return rawPath;
  const rel = posix.relative(posix.resolve(providerCwd), posix.resolve(trimmed));
  return rel && !rel.startsWith("..") && !posix.isAbsolute(rel) ? rel : rawPath;
}

/**
 * Owns the per-turn file manifest. Paths are normalized against the claimed
 * workspace once, and the most recent observation wins for write/delete races.
 * `providerCwd` is the provider's own working root when it differs from the
 * host folder (a remote VM); absolute paths under it count as project paths.
 */
export function createTurnTouchedFileTracker(cwdPath: string, providerCwd?: string): TurnTouchedFileTracker {
  const files = new Map<string, Pick<TurnTouchedFile, "deleted" | "kind">>();
  const written = new Map<string, (string | null)[]>();
  const replaced = new Map<string, (string | null)[]>();

  return {
    observe(file) {
      const path = normalizeWorkspaceEventPath(cwdPath, providerRelativePath(providerCwd, file.path));
      if (!path) return null;
      files.set(path, { deleted: file.deleted, ...(file.kind ? { kind: file.kind } : {}) });
      if (file.writtenSha256?.length) {
        written.set(path, [...(written.get(path) ?? []), ...file.writtenSha256]);
        // Kept aligned with `written`: a write that reported no replaced bytes records null.
        const replacedNow = file.writtenSha256.map((_, index) => file.replacedSha256?.[index] ?? null);
        replaced.set(path, [...(replaced.get(path) ?? []), ...replacedNow]);
      }
      return path;
    },
    snapshot() {
      return [...files.entries()]
        .map(([path, file]) => {
          const shas = written.get(path);
          const replacedShas = replaced.get(path);
          return {
            path,
            deleted: file.deleted,
            ...(file.kind ? { kind: file.kind } : {}),
            ...(shas ? { writtenSha256: shas } : {}),
            ...(replacedShas?.some((sha) => sha !== null) ? { replacedSha256: replacedShas } : {}),
          };
        })
        .sort((left, right) => left.path.localeCompare(right.path));
    },
  };
}

export function mergeTurnTouchedFiles(
  cwdPath: string,
  ...groups: ReadonlyArray<readonly TurnTouchedFile[]>
): TurnTouchedFile[] {
  const tracker = createTurnTouchedFileTracker(cwdPath);
  for (const group of groups) {
    for (const file of group) tracker.observe(file);
  }
  return tracker.snapshot();
}

/**
 * A completed pull overrides provider observations with its final host state.
 * Failed or incomplete pulls retain writes but suppress every deletion claim;
 * host-direct turns keep provider observations because no pull is required.
 */
export function mergeTurnTouchedFilesWithWorkspacePull(
  cwdPath: string,
  providerFiles: readonly TurnTouchedFile[],
  pullAuthority: WorkspacePullAuthority,
): TurnTouchedFile[] {
  if (pullAuthority.status === "not-required") {
    return mergeTurnTouchedFiles(cwdPath, providerFiles);
  }
  if (pullAuthority.status === "failed") {
    return mergeTurnTouchedFiles(
      cwdPath,
      providerFiles.filter((file) => !file.deleted),
      (pullAuthority.result?.changedPaths ?? []).map((path) => ({ path, deleted: false })),
      (pullAuthority.result?.changedDirectoryPaths ?? []).map((path) => ({
        path,
        deleted: false,
        kind: "directory" as const,
      })),
    );
  }
  const merged = mergeTurnTouchedFiles(
    cwdPath,
    pullAuthority.deletionsAuthoritative ? providerFiles : providerFiles.filter((file) => !file.deleted),
    pullAuthority.result.changedPaths.map((path) => ({ path, deleted: false })),
    pullAuthority.result.deletedPaths.map((path) => ({ path, deleted: true })),
    (pullAuthority.result.deletedDirectoryPaths ?? []).map((path) => ({
      path,
      deleted: true,
      kind: "directory" as const,
    })),
    (pullAuthority.result.changedDirectoryPaths ?? []).map((path) => ({
      path,
      deleted: false,
      kind: "directory" as const,
    })),
  );
  return merged;
}

/**
 * Resolves one turn's normalized manifest through the retained workspace root.
 * The caller owns path policy; this helper owns descriptor-bound parent/file
 * identities so the main sync orchestrator does not re-inline that contract.
 */
export function resolveTurnTouchedFilesAt(
  workspaceRootFd: number,
  touchedFiles: readonly TurnTouchedFile[],
  pathDecision: (file: {
    path: string;
    size: number;
    mimeType: string;
  }) => { ok: true } | { ok: false; reason: string },
): ResolvedTurnTouchedFiles {
  const files: DescriptorBoundWorkspaceFile[] = [];
  const deletedPaths = new Set<string>();
  const skippedFiles: Array<{ path: string; reason: string }> = [];
  const latestTouchedFiles = new Map(touchedFiles.map((file) => [file.path, file]));

  for (const touched of [...latestTouchedFiles.values()].sort((left, right) => left.path.localeCompare(right.path))) {
    const mimeType = detectMime(touched.path);
    const decision = pathDecision({ path: touched.path, size: 1, mimeType });
    if (!decision.ok) {
      skippedFiles.push({ path: touched.path, reason: decision.reason });
      continue;
    }
    if (touched.deleted) {
      deletedPaths.add(touched.path);
      continue;
    }
    const fileName = basename(touched.path);
    const parentPath = touched.path === fileName ? null : touched.path.slice(0, -(fileName.length + 1));
    const parentFd = openExistingDirectoryPathAt(workspaceRootFd, parentPath);
    if (parentFd === null) {
      skippedFiles.push({ path: touched.path, reason: "unsafe_path" });
      continue;
    }
    try {
      const parentMetadata = fstatSync(parentFd);
      const fileMetadata = statEnumeratedRegularFileAt(parentFd, fileName);
      if (!fileMetadata) {
        skippedFiles.push({ path: touched.path, reason: "unsafe_path" });
        continue;
      }
      files.push({
        path: touched.path,
        size: fileMetadata.size,
        mimeType,
        mtimeMs: fileMetadata.mtimeMs,
        parentPath,
        parentIdentity: { dev: parentMetadata.dev, ino: parentMetadata.ino },
        fileIdentity: { dev: fileMetadata.dev, ino: fileMetadata.ino },
      });
    } catch {
      skippedFiles.push({ path: touched.path, reason: "unsafe_path" });
    } finally {
      closeSync(parentFd);
    }
  }

  return { files, deletedPaths, skippedFiles };
}
