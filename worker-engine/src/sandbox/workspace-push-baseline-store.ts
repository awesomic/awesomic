/**
 * The push baseline of a chat's turn, kept inside that turn's sandbox.
 *
 * A live pull compares every sandbox file with the digest this turn pushed, so
 * a file the agent never touched cannot replace a sibling chat's newer save or
 * bring back a file the sibling deleted. Crash recovery replays the SAME
 * retained sandbox after the worker that held the baseline in memory is gone,
 * so the seed also writes the baseline into that sandbox, outside the project
 * and chat-context trees, and recovery reads it back from there.
 *
 * Only what a recovery pull consults is kept: the project file digests, the
 * project's directory paths, whether push enumerated every path, and the ignore
 * rules it enumerated under. Recovery never deletes, so directory identities and
 * the chat-context baseline are not carried.
 */
import { createHash } from "node:crypto";
import { posix } from "node:path";
import { gunzipSync, gzipSync } from "node:zlib";
import type { WorkspaceIgnoreRule } from "@/agent/workspace-ignore-rules.ts";
import { createLogger } from "@/shared/logger.ts";
import type { SandboxHandle } from "./backend.ts";
import { MAX_BRIDGE_FILES } from "./bridge-limits.ts";
import type { WorkspaceBridgeDeletionBaseline } from "./file-bridge.ts";

const log = createLogger("workspace-push-baseline");

const STORE_VERSION = 1;
/** Same scratch root the pull pagination state uses when a backend names none. */
const DEFAULT_SCRATCH_ROOT = "/tmp";

interface StoredWorkspacePushBaseline {
  version: typeof STORE_VERSION;
  selectionComplete: boolean;
  files: { path: string; size: number; digest: string }[];
  directories: string[];
  projectIgnore: WorkspaceIgnoreRule[];
}

/** One file per chat: the chat-context root is per chat, the workspace per legacy task. */
function storePath(sb: SandboxHandle, workspaceDir: string, chatContextRoot: string | null | undefined): string {
  const owner = createHash("sha256")
    .update(chatContextRoot ?? workspaceDir)
    .digest("hex")
    .slice(0, 32);
  return posix.join(sb.pullScratchRoot ?? DEFAULT_SCRATCH_ROOT, `.somic-push-baseline-${owner}.json.gz`);
}

/**
 * Record the baseline a seed produced. Never throws: a turn runs without it,
 * and recovery then falls back to keeping every existing host file. A missing
 * baseline removes any earlier turn's file so recovery can never read a stale one.
 */
export async function saveWorkspacePushBaseline(
  sb: SandboxHandle,
  workspaceDir: string,
  chatContextRoot: string | null | undefined,
  baseline: WorkspaceBridgeDeletionBaseline | undefined,
): Promise<void> {
  const path = storePath(sb, workspaceDir, chatContextRoot);
  try {
    if (!baseline) throw new Error("seed produced no push baseline");
    const stored: StoredWorkspacePushBaseline = {
      version: STORE_VERSION,
      selectionComplete: baseline.project.selectionComplete,
      files: baseline.project.files.map(({ path, size, digest }) => ({ path, size, digest })),
      directories: (baseline.project.directories ?? []).map((directory) => directory.path),
      projectIgnore: [...baseline.projectIgnore],
    };
    await sb.writeFile(path, gzipSync(JSON.stringify(stored)));
  } catch (error) {
    log.warn("push baseline not stored; recovery will tell this turn's edits apart by Files version digests", {
      error: String(error),
    });
    try {
      await sb.removeFile(path);
    } catch (removeError) {
      log.warn("stale push baseline not removed", { error: String(removeError) });
    }
  }
}

/** The baseline the last seed of this chat stored, or null when absent or unreadable. */
export async function loadWorkspacePushBaseline(
  sb: SandboxHandle,
  workspaceDir: string,
  chatContextRoot: string | null | undefined,
): Promise<WorkspaceBridgeDeletionBaseline | null> {
  try {
    const raw = await sb.readFile(storePath(sb, workspaceDir, chatContextRoot));
    return raw ? parseStoredWorkspacePushBaseline(gunzipSync(raw).toString("utf-8")) : null;
  } catch {
    return null;
  }
}

/** The sandbox is agent-writable, so every nested field is checked before use. */
export function parseStoredWorkspacePushBaseline(raw: string): WorkspaceBridgeDeletionBaseline | null {
  let value: Partial<StoredWorkspacePushBaseline>;
  try {
    value = JSON.parse(raw);
  } catch {
    return null;
  }
  if (
    !value ||
    value.version !== STORE_VERSION ||
    typeof value.selectionComplete !== "boolean" ||
    !Array.isArray(value.files) ||
    value.files.length > MAX_BRIDGE_FILES ||
    !Array.isArray(value.directories) ||
    !Array.isArray(value.projectIgnore)
  )
    return null;
  const filesValid = value.files.every(
    (file) =>
      typeof file?.path === "string" &&
      typeof file.size === "number" &&
      typeof file.digest === "string" &&
      /^[a-f0-9]{64}$/.test(file.digest),
  );
  const directoriesValid = value.directories.every((directory) => typeof directory === "string");
  const ignoreValid = value.projectIgnore.every(
    (rule) =>
      (rule?.kind === "name" || rule?.kind === "path") &&
      typeof rule.pattern === "string" &&
      typeof rule.directoryOnly === "boolean" &&
      (rule.negated === undefined || typeof rule.negated === "boolean"),
  );
  if (!filesValid || !directoriesValid || !ignoreValid) return null;
  return {
    project: {
      files: value.files,
      // Identities only guard deletions, which a recovery pull never makes.
      directories: value.directories.map((path) => ({ path, dev: 0, ino: 0 })),
      selectionComplete: value.selectionComplete,
    },
    chatContext: { files: [], directories: [], selectionComplete: false },
    projectIgnore: value.projectIgnore.map((rule) => ({ ...rule, negated: rule.negated === true })),
  };
}
