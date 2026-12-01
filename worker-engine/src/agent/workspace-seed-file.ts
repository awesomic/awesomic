import { createHash } from "node:crypto";
import { constants as fsConstants } from "node:fs";
import { type FileHandle, mkdir, open } from "node:fs/promises";
import { join } from "node:path";
import type { PgPool } from "@/db/pool.ts";
import { DEFAULT_WORKSPACE_FILE_MAX_BYTES } from "./workspace-file-limits.ts";
import {
  clearWorkspaceSeedCreateIntent,
  isWorkspaceSeedPath,
  loadWorkspaceSeedStateForSession,
  promoteWorkspaceSeedHostOwnership,
  recordWorkspaceSeedCreateIntent,
  relinquishWorkspaceSeedPath,
  type WorkspaceSeedPath,
  type WorkspaceSeedStateSelection,
} from "./workspace-seed-state.ts";

export interface WorkspaceHostSeedInput {
  path: WorkspaceSeedPath;
  content: string;
  source: "task.brief" | "design_md_chain";
  mimeType: "text/markdown";
}

export interface PreparedWorkspaceHostSeeds {
  createdPaths: WorkspaceSeedPath[];
  internalSeeds: Array<WorkspaceHostSeedInput & { sha256: string; size: number }>;
}

export type WorkspaceSeedTargetInspection =
  | { kind: "absent" }
  | { kind: "ambiguous" }
  | { kind: "regular"; sha256: string; size: number };

export type WorkspaceSeedTargetRead =
  | { kind: "absent" }
  | { kind: "ambiguous" }
  | { kind: "oversized" }
  | { kind: "regular"; bytes: Uint8Array; sha256: string; size: number };

export const WORKSPACE_SEED_SYNC_REASON = {
  LEGACY_UNKNOWN: "legacy_unknown",
  OWNERSHIP_RELINQUISHED: "ownership_relinquished",
} as const;

export type WorkspaceSeedSyncReason = (typeof WORKSPACE_SEED_SYNC_REASON)[keyof typeof WORKSPACE_SEED_SYNC_REASON];

const WORKSPACE_SEED_INSPECTION_CHUNK_BYTES = 64 * 1024;

export async function createWorkspaceSeedFileExclusive(input: {
  cwdPath: string;
  path: WorkspaceSeedPath;
  content: string;
  openFile?: (path: string, flags: number, mode: number) => Promise<FileHandle>;
}): Promise<{ created: true } | { created: false; reason: "target_present" }> {
  assertWorkspaceSeedPath(input.path);
  await mkdir(input.cwdPath, { recursive: true });
  const target = join(input.cwdPath, input.path);
  let handle: FileHandle;
  try {
    handle = await (input.openFile ?? open)(
      target,
      fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_EXCL | (fsConstants.O_NOFOLLOW ?? 0),
      0o600,
    );
  } catch (err) {
    if (isTargetPresentError(err)) return { created: false, reason: "target_present" };
    throw err;
  }

  try {
    await handle.writeFile(input.content, "utf8");
    await handle.sync();
    return { created: true };
  } finally {
    await handle.close();
  }
}

export async function inspectWorkspaceSeedTarget(
  cwdPath: string,
  path: WorkspaceSeedPath,
  options: {
    openFile?: (path: string, flags: number) => Promise<FileHandle>;
  } = {},
): Promise<WorkspaceSeedTargetInspection> {
  const result = await readWorkspaceSeedTargetBounded(cwdPath, path, options);
  if (result.kind !== "regular") {
    return result.kind === "absent" ? result : { kind: "ambiguous" };
  }
  return {
    kind: "regular",
    sha256: result.sha256,
    size: result.size,
  };
}

export async function readWorkspaceSeedTargetBounded(
  cwdPath: string,
  path: WorkspaceSeedPath,
  options: {
    maxBytes?: number;
    openFile?: (path: string, flags: number) => Promise<FileHandle>;
  } = {},
): Promise<WorkspaceSeedTargetRead> {
  assertWorkspaceSeedPath(path);
  const maxBytes = options.maxBytes ?? DEFAULT_WORKSPACE_FILE_MAX_BYTES;
  if (!Number.isSafeInteger(maxBytes) || maxBytes < 0) {
    throw new Error("Workspace seed read limit must be a non-negative safe integer");
  }
  let handle: FileHandle;
  try {
    handle = await (options.openFile ?? open)(
      join(cwdPath, path),
      fsConstants.O_RDONLY | fsConstants.O_NONBLOCK | (fsConstants.O_NOFOLLOW ?? 0),
    );
  } catch (err) {
    if (isMissingTargetError(err)) return { kind: "absent" };
    if (isTargetPresentError(err)) return { kind: "ambiguous" };
    return { kind: "ambiguous" };
  }
  try {
    const stat = await handle.stat();
    if (!stat.isFile()) return { kind: "ambiguous" };
    if (stat.size > maxBytes) return { kind: "oversized" };
    const hash = createHash("sha256");
    const chunk = new Uint8Array(WORKSPACE_SEED_INSPECTION_CHUNK_BYTES);
    const chunks: Uint8Array[] = [];
    let size = 0;
    while (true) {
      const remaining = maxBytes - size;
      const readLength = Math.min(chunk.byteLength, remaining + 1);
      const { bytesRead } = await handle.read(chunk, 0, readLength, null);
      if (bytesRead === 0) break;
      size += bytesRead;
      if (size > maxBytes) return { kind: "oversized" };
      const bytes = chunk.slice(0, bytesRead);
      chunks.push(bytes);
      hash.update(bytes);
    }
    return {
      kind: "regular",
      bytes: Buffer.concat(
        chunks.map((bytes) => Buffer.from(bytes)),
        size,
      ),
      sha256: hash.digest("hex"),
      size,
    };
  } catch {
    return { kind: "ambiguous" };
  } finally {
    await handle.close().catch(() => undefined);
  }
}

export async function prepareWorkspaceHostSeeds(
  pool: PgPool,
  input: {
    taskId: string;
    sessionId: string;
    cwdPath: string;
    seeds: readonly WorkspaceHostSeedInput[];
    createFile?: typeof createWorkspaceSeedFileExclusive;
  },
): Promise<PreparedWorkspaceHostSeeds> {
  let selection = await loadWorkspaceSeedStateForSession(pool, input.sessionId);
  if (selection.kind === "invalid") {
    throw new Error(`Workspace seed state for session ${input.sessionId} is malformed or ambiguous`);
  }
  selection = await recoverPendingCreate(pool, input, selection);

  const createdPaths: WorkspaceSeedPath[] = [];
  const internalSeeds: PreparedWorkspaceHostSeeds["internalSeeds"] = [];
  for (const seed of input.seeds) {
    const sha256 = workspaceSeedSha256(seed.content);
    const size = Buffer.byteLength(seed.content);
    const state = selection.kind === "trusted" ? selection.state.files[seed.path] : undefined;

    if (state?.ownership === "relinquished") continue;
    if (state?.ownership === "host_owned") {
      const target = await inspectWorkspaceSeedTarget(input.cwdPath, seed.path);
      if (target.kind === "regular" && target.sha256 === state.sha256) {
        internalSeeds.push({ ...seed, sha256: state.sha256, size: target.size });
        continue;
      }
      const relinquished = await relinquishWorkspaceSeedPath(pool, {
        taskId: input.taskId,
        sessionId: input.sessionId,
        path: seed.path,
      });
      selection = { kind: "trusted", state: relinquished };
      continue;
    }

    const target = await inspectWorkspaceSeedTarget(input.cwdPath, seed.path);
    if (target.kind !== "absent") {
      const relinquished = await relinquishWorkspaceSeedPath(pool, {
        taskId: input.taskId,
        sessionId: input.sessionId,
        path: seed.path,
      });
      selection = { kind: "trusted", state: relinquished };
      continue;
    }

    const pending = await recordWorkspaceSeedCreateIntent(pool, {
      taskId: input.taskId,
      sessionId: input.sessionId,
      path: seed.path,
      sha256,
    });
    selection = { kind: "trusted", state: pending };
    const created = await (input.createFile ?? createWorkspaceSeedFileExclusive)({
      cwdPath: input.cwdPath,
      path: seed.path,
      content: seed.content,
    });
    if (!created.created) {
      const relinquished = await relinquishWorkspaceSeedPath(pool, {
        taskId: input.taskId,
        sessionId: input.sessionId,
        path: seed.path,
      });
      selection = { kind: "trusted", state: relinquished };
      continue;
    }

    const promoted = await promoteWorkspaceSeedHostOwnership(pool, {
      taskId: input.taskId,
      sessionId: input.sessionId,
      path: seed.path,
      sha256,
    });
    selection = { kind: "trusted", state: promoted };
    createdPaths.push(seed.path);
    internalSeeds.push({ ...seed, sha256, size });
  }
  return { createdPaths, internalSeeds };
}

export async function reconcileWorkspaceSeedForSync(
  pool: PgPool,
  input: {
    taskId: string;
    sessionId: string;
    cwdPath: string;
    path: WorkspaceSeedPath;
  },
  selection: WorkspaceSeedStateSelection,
): Promise<{ suppress: boolean; selection: WorkspaceSeedStateSelection; reason?: WorkspaceSeedSyncReason }> {
  if (selection.kind !== "trusted") {
    return { suppress: false, selection, reason: WORKSPACE_SEED_SYNC_REASON.LEGACY_UNKNOWN };
  }
  const target = await inspectWorkspaceSeedTarget(input.cwdPath, input.path);
  if (selection.state.pending_create?.path === input.path && target.kind !== "absent") {
    const state = await relinquishWorkspaceSeedPath(pool, input);
    return {
      suppress: false,
      selection: { kind: "trusted", state },
      reason: WORKSPACE_SEED_SYNC_REASON.OWNERSHIP_RELINQUISHED,
    };
  }
  const ownership = selection.state.files[input.path];
  if (ownership?.ownership !== "host_owned") return { suppress: false, selection };
  if (target.kind === "regular" && target.sha256 === ownership.sha256) {
    return { suppress: true, selection };
  }
  const state = await relinquishWorkspaceSeedPath(pool, input);
  return {
    suppress: false,
    selection: { kind: "trusted", state },
    reason: WORKSPACE_SEED_SYNC_REASON.OWNERSHIP_RELINQUISHED,
  };
}

async function recoverPendingCreate(
  pool: PgPool,
  input: { taskId: string; sessionId: string; cwdPath: string },
  selection: WorkspaceSeedStateSelection,
): Promise<WorkspaceSeedStateSelection> {
  if (selection.kind !== "trusted" || !selection.state.pending_create) return selection;
  const pending = selection.state.pending_create;
  const target = await inspectWorkspaceSeedTarget(input.cwdPath, pending.path);
  const state =
    target.kind === "absent"
      ? await clearWorkspaceSeedCreateIntent(pool, {
          taskId: input.taskId,
          sessionId: input.sessionId,
          path: pending.path,
        })
      : await relinquishWorkspaceSeedPath(pool, {
          taskId: input.taskId,
          sessionId: input.sessionId,
          path: pending.path,
        });
  return { kind: "trusted", state };
}

function assertWorkspaceSeedPath(path: string): asserts path is WorkspaceSeedPath {
  if (!isWorkspaceSeedPath(path) || path.includes("/")) {
    throw new Error(`Workspace seed path must be a recognized direct child: ${path}`);
  }
}

function isTargetPresentError(err: unknown): boolean {
  return hasErrorCode(err, "EEXIST") || hasErrorCode(err, "ELOOP");
}

function isMissingTargetError(err: unknown): boolean {
  return hasErrorCode(err, "ENOENT");
}

function hasErrorCode(err: unknown, code: string): boolean {
  return Boolean(err && typeof err === "object" && "code" in err && (err as { code?: unknown }).code === code);
}

export function workspaceSeedSha256(content: string | Uint8Array): string {
  return createHash("sha256").update(content).digest("hex");
}
