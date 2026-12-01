/**
 * Contract for reaching a project's Drive through its shared project VM.
 *
 * The project VM layer implements it; the Drive-as-root layer codes against it:
 * the one-way mirror refresh (`queue/turn-workspace-export.ts`), the add-only
 * bootstrap (`sandbox/drive-mirror-bootstrap.ts`) and the Files write-through
 * (`project-files/drive-write-through.ts`). Each member names the plan item it
 * exists for ("L3 item N"); nothing here is wired into product code yet.
 *
 * Safety contract every implementation must keep:
 * - Every Drive operation runs inside the VM as the project's app principal
 *   (the `a-<hex7>` user of the `app_project_only_v1` lane, group `p-<hex7>`),
 *   through the one chat launcher, never as root and never as a chat.
 * - Every path is project-relative and passes `parseProjectDrivePath` before
 *   anything runs in the VM; `.studio/` and anything outside the root are refused.
 * - No operation follows a symlink in any path component (`O_NOFOLLOW` per
 *   component, `mv -T`, `rm` of the link itself), so a planted link can never
 *   carry a write outside the project root.
 */

import type { WorkspaceIgnoreRules } from "@/agent/workspace-ignore-rules.ts";
import { WorkerError } from "@/shared/errors.ts";

/** Why a caller holds the project VM: each holds the shared lifecycle lock for the lease's life. */
export const PROJECT_DRIVE_LEASE_REASONS = {
  /** An agent turn's end-of-turn mirror refresh, under the turn's own attachment (L3 item 2). */
  Turn: "turn",
  /** A Files UI or product writer applying its change on the Drive (L3 item 5). */
  FilesWrite: "files_write",
  /** A wake or pre-destroy mirror refresh with no turn attached (L3 item 2). */
  MirrorRefresh: "mirror_refresh",
  /** The keychain API pushing a running VM's sealed headers after a sealed key changed (`queue/turn-sealed-policy.ts`). */
  KeychainPolicy: "keychain_policy",
  /** A chat reading a file Files has not mirrored yet, straight off an awake VM's Drive (`api/routes/agent-cwd.ts`). */
  FileRead: "file_read",
} as const;
export type ProjectDriveLeaseReason = (typeof PROJECT_DRIVE_LEASE_REASONS)[keyof typeof PROJECT_DRIVE_LEASE_REASONS];

/** Longest wait for the shared lifecycle lock; past it a draining VM fails the open fast (L3 item 5). */
export const PROJECT_DRIVE_LOCK_WAIT_MS = 5_000;

/** Longest wait of a Files write for a free non-turn open slot on its project VM. */
export const PROJECT_DRIVE_FILES_SLOT_WAIT_MS = 30_000;

/** Longest wait of a chat file read for a free non-turn open slot: a busy Drive answers the miss instead. */
export const PROJECT_DRIVE_READ_SLOT_WAIT_MS = 2_000;

export const PROJECT_DRIVE_ERROR_CODES = {
  DrainInProgress: "PROJECT_DRIVE_DRAIN_IN_PROGRESS",
  VmUnavailable: "PROJECT_DRIVE_VM_UNAVAILABLE",
  PathRefused: "PROJECT_DRIVE_PATH_REFUSED",
  Busy: "PROJECT_DRIVE_BUSY",
} as const;

/**
 * A drain holds the exclusive lifecycle lock past the caller's wait; a Files
 * write fails fast (L3 item 5). The lease's lock pool with no free connection
 * raises it too (`project-vm-lease.ts`), so a turn requeues; that is no
 * restart, so the message names none. Some callers show it as it is (an app start).
 */
export class DrainInProgressError extends Error {
  readonly code = PROJECT_DRIVE_ERROR_CODES.DrainInProgress;
  constructor() {
    super(`${PROJECT_DRIVE_ERROR_CODES.DrainInProgress}: the project VM is busy`);
    this.name = "DrainInProgressError";
  }
}

/** Bounds the cause-chain walk below; `seen` stops a cycle. */
const MAX_RESTART_REFUSAL_CAUSE_DEPTH = 8;

/**
 * True when the project VM refused this caller because it is restarting.
 *
 * The refusal reaches callers in two shapes: `DrainInProgressError` itself, or
 * the Files write boundary's 503 (`project-files/drive-write-through.ts`
 * `openFilesDriveLease`), which re-throws it as a `WorkerError` with the same
 * code so a Files route can answer the person. An agent turn reaches the VM
 * through both, so it must recognise both to wait for the restart instead of
 * failing. Matched by type and code, never by prose; any other Drive code
 * (busy, unavailable) is a different refusal and is not admitted. A lock pool
 * with no free connection arrives as the same type, so it requeues the same way.
 */
export function isProjectVmRestartRefusal(error: unknown): boolean {
  const seen = new Set<unknown>();
  let current = error;
  for (let depth = 0; depth < MAX_RESTART_REFUSAL_CAUSE_DEPTH; depth += 1) {
    if (!(current instanceof Error) || seen.has(current)) return false;
    if (current instanceof DrainInProgressError) return true;
    if (current instanceof WorkerError && current.code === PROJECT_DRIVE_ERROR_CODES.DrainInProgress) return true;
    seen.add(current);
    current = current.cause;
  }
  return false;
}

/** Every non-turn open slot stayed taken past the caller's slot wait; nothing was changed. */
export class DriveBusyError extends Error {
  readonly code = PROJECT_DRIVE_ERROR_CODES.Busy;
  constructor() {
    super(`${PROJECT_DRIVE_ERROR_CODES.Busy}: every Drive open slot is taken`);
    this.name = "DriveBusyError";
  }
}

/** The project VM could not be reached or created; nothing was changed (L3 items 2, 4, 5). */
export class VmUnavailableError extends Error {
  readonly code = PROJECT_DRIVE_ERROR_CODES.VmUnavailable;
  constructor(options?: { cause?: unknown }) {
    super(`${PROJECT_DRIVE_ERROR_CODES.VmUnavailable}: the project VM is unavailable`, options);
    this.name = "VmUnavailableError";
  }
}

/** A path outside the root, under `.studio/`, malformed, or through a symlink; nothing ran (S6). */
export class PathRefusedError extends Error {
  readonly code = PROJECT_DRIVE_ERROR_CODES.PathRefused;
  constructor(readonly reason: "invalid" | "outside_root" | "studio" | "symlink") {
    super(`${PROJECT_DRIVE_ERROR_CODES.PathRefused}: ${reason}`);
    this.name = "PathRefusedError";
  }
}

/** The worker-owned project directory; the write-through refuses it (L3 item 5, S6). */
export const PROJECT_DRIVE_STUDIO_DIRECTORY = ".studio";

/**
 * The one path boundary for every Drive operation: a normalized POSIX path
 * relative to the Drive root. Returns it unchanged or throws `PathRefusedError`.
 */
export function parseProjectDrivePath(path: string): string {
  if (typeof path !== "string" || path.length === 0 || path.includes("\0")) throw new PathRefusedError("invalid");
  if (path.startsWith("/")) throw new PathRefusedError("outside_root");
  const segments = path.split("/");
  if (segments.some((segment) => segment === "..")) throw new PathRefusedError("outside_root");
  if (segments.some((segment) => segment === "" || segment === ".")) throw new PathRefusedError("invalid");
  if (segments[0] === PROJECT_DRIVE_STUDIO_DIRECTORY) throw new PathRefusedError("studio");
  return path;
}

/** One entry of a Drive scan. Links are never followed and never listed. */
export interface ProjectDriveEntry {
  path: string;
  kind: "file" | "directory";
  /** Bytes; 0 for a directory. */
  size: number;
  /** The entry's mtime as is: a copy that keeps an old mtime (`cp -p`, `tar x`, `unzip -o`) moves it backwards. */
  mtimeMs: number;
  /** The entry's ctime: it moves on every write only where the Drive's file system updates it. */
  ctimeMs: number;
  /** Hex SHA-256; null for a directory or a file over `hashMaxBytes` (over-cap rows, L3 item 2). */
  sha256: string | null;
  /**
   * The entry's owning uid: on a project VM every chat runs as its own uid, so
   * a file a chat created (or replaced) is owned by that chat. Absent when the
   * source cannot say (a test fake); the turn end then counts it as its own.
   */
  ownerUid?: number;
}

export interface ProjectDriveScanInput {
  /** Scan only these paths and their subtrees (per-path refresh after a UI write); the whole root when absent. */
  paths?: readonly string[];
  /** The project's merged `ignore` rules; ignored subtrees are pruned, not listed (L3 items 2, 3). */
  ignore: WorkspaceIgnoreRules;
  /** Stop listing past this many entries (`MAX_BRIDGE_SCANNED_ENTRIES`). */
  maxEntries: number;
  /**
   * Stop listing once this many directories are listed (`MAX_BRIDGE_DIRECTORIES`).
   * Checked before the first root too, so `0` lists nothing, even a single file.
   */
  maxDirectories: number;
  /** Files larger than this get `sha256: null` (the sync cap). */
  hashMaxBytes: number;
  /** Stops the listing; without it the operation's default timeout applies. */
  signal?: AbortSignal;
}

export interface ProjectDriveScan {
  entries: ProjectDriveEntry[];
  /** True only when the whole requested non-ignored tree was listed; the mirror trashes only then (L3 item 2). */
  complete: boolean;
  /** The listing stopped at `maxEntries` or `maxDirectories`, as opposed to an unreadable or vanished entry. */
  capped?: boolean;
  /** Files (and `dir/` folders) the scan was not permitted to read; they also make it incomplete. Absent means none. */
  unreadablePaths?: string[];
  /**
   * Folders reached through a link: never followed, so nothing under them is
   * known to be gone, while the rest of the scan can still be complete. Absent means none.
   */
  linkedFolders?: string[];
}

/** Whether `path` is one of the scan's linked folders or below one; compared case-insensitively, so it protects more, never less. */
export function isUnderLinkedFolder(path: string, linkedFolders: readonly string[] | undefined): boolean {
  const key = path.toLowerCase();
  return (linkedFolders ?? []).some((folder) => {
    const prefix = folder.toLowerCase();
    return key === prefix || key.startsWith(`${prefix}/`);
  });
}

export interface ProjectDriveCommandInput {
  cmd: string;
  args: readonly string[];
  /** Project-relative working directory; the Drive root when absent. */
  cwd?: string;
  /** Explicit allowlist; never `process.env`. */
  env?: Record<string, string>;
  timeoutMs?: number;
  signal?: AbortSignal;
}

export interface ProjectDriveCommandResult {
  exitCode: number;
  stdout: string;
  stderr: string;
}

/**
 * One held project VM. Every member runs inside the VM as the project app
 * principal. Hold it only for the operation; `release()` drops the shared
 * lifecycle lock so sleep, reap and drain can proceed.
 */
/**
 * Most bytes one Drive read carries inline, as base64 inside the VM command's
 * JSON result. A bigger file (an agent-made video) is copied raw into a private
 * stage and downloaded, so the worker holds it once, not as a string 4/3 its size.
 */
export const PROJECT_DRIVE_INLINE_READ_MAX_BYTES = 8 * 1024 * 1024;

export interface ProjectDriveLease {
  readonly projectId: string;
  readonly reason: ProjectDriveLeaseReason;
  /** The mounted Drive's `Drive.driveId`; compared with `bootstrapped_drive_id` (L3 items 2, 4). */
  readonly driveId: string;
  /** Absolute path of the Drive root inside the VM (the project root, L3 item 1). */
  readonly driveRoot: string;
  /** The app principal's private 0700 temp directory inside the VM, off the Drive (stream token header, S3). */
  readonly tempRoot: string;
  /** True when this open created or woke the VM: the write-through arms the 5-minute idle (L3 item 5). */
  readonly woke: boolean;

  /** Run a command as the project app principal in the Drive root (streamed uploads and bootstrap, L3 items 4, 6). */
  runAsApp(input: ProjectDriveCommandInput): Promise<ProjectDriveCommandResult>;
  /**
   * Write bytes at a path, creating parent folders. `exclusive` fails with
   * `"exists"` instead of replacing (the add-only bootstrap, L3 item 4); the
   * default replaces (last writer wins, L3 item 5).
   */
  writeFile(
    path: string,
    bytes: Uint8Array,
    options?: { exclusive?: boolean; mode?: 0o664 | 0o775 },
  ): Promise<"written" | "exists">;
  /**
   * Read one file, or null when absent; refuses over `maxBytes` (per-path refresh, L3 items 2, 5).
   * A file over `PROJECT_DRIVE_INLINE_READ_MAX_BYTES` is copied raw and downloaded, never inlined.
   */
  readFile(path: string, options: { maxBytes: number }): Promise<Uint8Array | null>;
  /**
   * Read many files in one VM command (the mirror's batches). Each path maps
   * to its bytes, or null when it is absent, a link, not a regular file, over
   * its `maxBytes` or over `PROJECT_DRIVE_INLINE_READ_MAX_BYTES`; the next
   * refresh decides such a path from a new scan.
   */
  readFiles(files: readonly { path: string; maxBytes: number }[]): Promise<Map<string, Uint8Array | null>>;
  /** Rename or move a file or folder; `noReplace` fails with `"exists"` (restore's 409, L3 item 5). */
  rename(from: string, to: string, options?: { noReplace?: boolean }): Promise<"renamed" | "exists" | "absent">;
  /**
   * Rename `from` over `to` only while `to` is a regular file holding exactly
   * the bytes with this sha256 hex digest, else `"changed"` (a conditional save
   * over a file another chat changed on the Drive); `"absent_target"` when `to`
   * is not there, `"absent"` when `from` is not. One VM step: an atomic swap
   * whose displaced file is checked and swapped back when it changed meanwhile;
   * it throws, replacing nothing, where the Drive's file system has no atomic swap.
   * `"changed_temp_kept"`: `from` may hold someone's work — a write that landed
   * on the staged file between the swap and the swap back, a writer still
   * holding it, another chat's page a failed swap back left there, or the
   * outcome of a command that ended without an answer — so the caller must
   * keep it, never remove it, and must pass a `from` no stale-temp sweep
   * removes (a write temp). A throw comes before anything moved: `from` is the
   * caller's staged file.
   */
  replaceIfUnchanged(
    from: string,
    to: string,
    sha256: string,
  ): Promise<"renamed" | "absent" | "absent_target" | "changed" | "changed_temp_kept">;
  /** Create a folder and its parents (folder create, L3 item 5). */
  makeDirectory(path: string): Promise<void>;
  /**
   * Remove one file, or one folder only when empty; never recursive. Folder
   * delete removes each row's path, then empty folders deepest first (L3 item 5).
   */
  remove(path: string): Promise<"removed" | "absent" | "not_empty">;
  /** List the tree under caps, without following links (mirror refresh, L3 item 2; bootstrap's "lacks", item 4). */
  scan(input: ProjectDriveScanInput): Promise<ProjectDriveScan>;
  /** Drop the shared lifecycle lock; idempotent. */
  release(): Promise<void>;
}

export interface ProjectDriveOpenInput {
  projectId: string;
  reason: ProjectDriveLeaseReason;
  signal?: AbortSignal;
  /** Attach only to a running VM; a sleeping project throws `VmUnavailableError` and is never woken. */
  ifAwake?: boolean;
  /**
   * Bounds only the wait for a free open slot; when it aborts first the open
   * throws `DriveBusyError`. It never aborts a VM create or wake in progress.
   */
  slotWaitSignal?: AbortSignal;
}

/** Entry point the project VM layer implements. */
export interface ProjectDriveAccess {
  /** Get or create `pvm-<projectId>` (waking it), mount check, and hold the shared lifecycle lock (L3 items 2, 4, 5). */
  open(input: ProjectDriveOpenInput): Promise<ProjectDriveLease>;
  /** `project_drive_state.bootstrapped_drive_id`, or null (L3 items 2, 4). */
  readBootstrappedDriveId(projectId: string): Promise<string | null>;
  /** Upsert `bootstrapped_drive_id` after the last bootstrap copy (L3 item 4). */
  writeBootstrappedDriveId(projectId: string, driveId: string): Promise<void>;
}
