import { DEV_SERVER_CONFIG_FILE } from "@/agent/dev-server-config.ts";
import { MAX_BRIDGE_DIRECTORIES, MAX_BRIDGE_FILE_BYTES } from "@/sandbox/bridge-limits.ts";
import type {
  WorkspaceBridgeFailedPath,
  WorkspaceBridgeOversizedFile,
  WorkspaceBridgeResult,
  WorkspaceBridgeRootKind,
} from "@/sandbox/file-bridge.ts";
import { MAX_BRIDGE_SCANNED_ENTRIES } from "@/sandbox/file-bridge.ts";
import { WORKSPACE_RESTORE_FAILURE_MESSAGE_PREFIX } from "@/shared/types/events.ts";

/**
 * Why this module exists (production, 2026-08): `workspace_restore_failed` was
 * 43% of live agent errors and it locked two projects out of Studio entirely —
 * one designer for five days. Both causes were STABLE properties of the host
 * tree (a single 83.8 MB `.fig`; a 21,957-entry / 5,254-directory project), so
 * every one of the three deliveries re-read the same tree, failed identically,
 * and burned a full sandbox create → restore → destroy cycle. The designer then
 * saw only "This generation failed and its retries were exhausted."
 *
 * This module turns that bare failure into a diagnosis: which cap was crossed,
 * whether another delivery could possibly behave differently, and what to tell
 * the designer to DO about it.
 *
 * It deliberately does NOT relax the restore contract. A restore that did not
 * complete still fails the turn; it just fails on delivery 1 and explains why.
 */

/**
 * Skip reasons that are a stable property of the host tree. Re-reading the same
 * workspace produces them again, so extra deliveries can only repeat the same
 * failure at the cost of another sandbox lifecycle.
 *
 * This list mirrors `file-bridge.ts`'s `isTerminalSelectionFailure`, minus two
 * deliberate exclusions:
 *
 * - `file_count_cap` / `total_cap` are NOT terminal. `MAX_BRIDGE_FILES` and
 *   `MAX_BRIDGE_TOTAL_BYTES` are per-STAGE budgets and `copyRootInStages` carries
 *   completed paths forward, so a restore crosses them and still completes.
 *   Treating them as deterministic would make a staged restore that later hit a
 *   transient write fault settle on delivery 1 — burning the retry budget that
 *   fault needed — and tell the designer to "remove files" when file count was
 *   never the problem.
 * - `read_failed` IS terminal in the bridge, but it folds in the `absent` case (a
 *   file enumerated then deleted mid-scan). That is a race, not a property of the
 *   tree, so it keeps the normal delivery budget.
 *
 * Everything else the bridge records (`transfer_failed`, `removal_failed`,
 * `directory_create_failed`, `directory_transfer_failed`,
 * `persistent_restore_reconciliation_cap`) is an infrastructure fault or a racing
 * writer: another delivery may legitimately succeed.
 *
 * Folder depth is not a cap: a folder at any depth restores, and a path too
 * long for the sandbox (`path_too_long`) is excluded without failing the restore.
 */
const DETERMINISTIC_RESTORE_CAP_REASONS = ["oversized", "entry_count_cap", "directory_count_cap"] as const;
export type WorkspaceRestoreCapReason = (typeof DETERMINISTIC_RESTORE_CAP_REASONS)[number];

/** Bounded retention: the diagnosis rides an Error into logs and settlement. */
export const MAX_RETAINED_RESTORE_FAILED_PATHS = 20;
export const MAX_RETAINED_RESTORE_OVERSIZED_FILES = 5;

export interface WorkspaceRestoreDiagnosis {
  /** `missing` when the bridge produced no result at all. */
  completion: "completed" | "incomplete" | "missing";
  /**
   * Which root's selection aborted the restore, when the bridge said so. Null
   * means unknown, and the prose falls back to the project wording — the case
   * that produced every measured production lockout.
   */
  root: WorkspaceBridgeRootKind | null;
  skipped: Record<string, number>;
  /** Bounded to `MAX_RETAINED_RESTORE_FAILED_PATHS`; see `failedPathCount` for the true total. */
  failedPaths: WorkspaceBridgeFailedPath[];
  failedPathCount: number;
  /** Bounded to `MAX_RETAINED_RESTORE_OVERSIZED_FILES`. */
  oversizedFiles: WorkspaceBridgeOversizedFile[];
  /** Crossed caps, most actionable first. */
  deterministicReasons: WorkspaceRestoreCapReason[];
  deterministic: boolean;
  /** User-facing prose. Names the cause and the action, never the internals. */
  message: string;
}

/**
 * Every branch below opens with `WORKSPACE_RESTORE_FAILURE_MESSAGE_PREFIX`. That
 * opening is the public boundary's marker for "bounded, user-safe restore prose"
 * (see its definition), so composing it here — rather than repeating the words —
 * keeps the producer and the sanitizer's bypass provably in sync.
 */
const GENERIC_RESTORE_MESSAGE = `${WORKSPACE_RESTORE_FAILURE_MESSAGE_PREFIX} because your project files could not be loaded. Send a new message to try again.`;

/**
 * True when the message would point at the project's `ignore` list: a folder or
 * entry count cap crossed in the project tree. Only then is the generated-folder
 * scan (`findGeneratedFolders`) worth running.
 */
export function suggestsProjectIgnore(result: WorkspaceBridgeResult | null): boolean {
  if (!result || result.incompleteRoot === "chat_context") return false;
  return (result.skipped.entry_count_cap ?? 0) > 0 || (result.skipped.directory_count_cap ?? 0) > 0;
}

/**
 * `generatedFolders` are folder names the project really has (see
 * `findGeneratedFolders`); the count-cap message offers them as exact `ignore`
 * entries. It is a suggestion only: nothing is written into the user's config.
 */
export function diagnoseWorkspaceRestore(
  result: WorkspaceBridgeResult | null,
  generatedFolders: readonly string[] = [],
): WorkspaceRestoreDiagnosis {
  const skipped = { ...(result?.skipped ?? {}) };
  const failedPaths = result?.failedPaths ?? [];
  const oversizedFiles = result?.oversizedFiles ?? [];
  const deterministicReasons = DETERMINISTIC_RESTORE_CAP_REASONS.filter((reason) => (skipped[reason] ?? 0) > 0);
  const root = result?.incompleteRoot ?? null;
  return {
    completion: result ? result.completion : "missing",
    root,
    skipped,
    failedPaths: failedPaths.slice(0, MAX_RETAINED_RESTORE_FAILED_PATHS),
    failedPathCount: failedPaths.length,
    oversizedFiles: oversizedFiles.slice(0, MAX_RETAINED_RESTORE_OVERSIZED_FILES),
    deterministicReasons: [...deterministicReasons],
    deterministic: deterministicReasons.length > 0,
    message: buildRestoreMessage(deterministicReasons, skipped, oversizedFiles, root, generatedFolders),
  };
}

/**
 * The restore handshake for a persistent sandbox did not complete. Typed so the
 * worker can settle a deterministic failure on its FIRST delivery and so cause
 * attribution stops depending on matching prose.
 */
export class PersistentWorkspaceRestoreIncompleteError extends Error {
  readonly completion: WorkspaceRestoreDiagnosis["completion"];
  readonly root: WorkspaceBridgeRootKind | null;
  readonly skipped: Record<string, number>;
  readonly failedPaths: WorkspaceBridgeFailedPath[];
  readonly failedPathCount: number;
  readonly oversizedFiles: WorkspaceBridgeOversizedFile[];
  readonly deterministicReasons: WorkspaceRestoreCapReason[];
  readonly deterministic: boolean;

  constructor(diagnosis: WorkspaceRestoreDiagnosis) {
    super(diagnosis.message);
    this.name = "PersistentWorkspaceRestoreIncompleteError";
    this.completion = diagnosis.completion;
    this.root = diagnosis.root;
    this.skipped = diagnosis.skipped;
    this.failedPaths = diagnosis.failedPaths;
    this.failedPathCount = diagnosis.failedPathCount;
    this.oversizedFiles = diagnosis.oversizedFiles;
    this.deterministicReasons = diagnosis.deterministicReasons;
    this.deterministic = diagnosis.deterministic;
  }

  /** Structured detail for logs — never the user-facing prose. */
  toLogDetail(): Record<string, unknown> {
    return {
      completion: this.completion,
      // A closed enum, not a path: safe to log, and the only thing that says
      // whether the designer's own files or this chat's context gave up.
      root: this.root,
      skipped: this.skipped,
      failed_path_count: this.failedPathCount,
      deterministic: this.deterministic,
      deterministic_reasons: this.deterministicReasons,
    };
  }
}

const MAX_CAUSE_CHAIN_DEPTH = 8;

/**
 * `agent-worker.ts` re-throws the restore failure directly on the warm-lease
 * path but wraps it in `{ cause }` on the cold-lease and quarantine paths, so
 * both classification and the terminal-settlement decision must look through
 * the chain rather than at the outermost error only.
 */
export function findPersistentWorkspaceRestoreIncomplete(
  error: unknown,
): PersistentWorkspaceRestoreIncompleteError | null {
  const seen = new Set<unknown>();
  let current = error;
  for (let depth = 0; depth < MAX_CAUSE_CHAIN_DEPTH; depth++) {
    if (current === null || typeof current !== "object" || seen.has(current)) return null;
    if (current instanceof PersistentWorkspaceRestoreIncompleteError) return current;
    seen.add(current);
    current = (current as { cause?: unknown }).cause;
  }
  return null;
}

/** True when another delivery could only repeat the same restore failure. */
export function isDeterministicWorkspaceRestoreFailure(error: unknown): boolean {
  return findPersistentWorkspaceRestoreIncomplete(error)?.deterministic === true;
}

function buildRestoreMessage(
  reasons: readonly WorkspaceRestoreCapReason[],
  skipped: Record<string, number>,
  oversizedFiles: readonly WorkspaceBridgeOversizedFile[],
  root: WorkspaceBridgeRootKind | null,
  generatedFolders: readonly string[],
): string {
  const [headlineReason, ...secondary] = reasons;
  if (!headlineReason) return GENERIC_RESTORE_MESSAGE;
  const also =
    secondary.length > 0 ? ` Also over the limit: ${secondary.map((reason) => CAP_LABELS[reason]).join(", ")}.` : "";
  if (root === "chat_context") return chatContextCapMessage(headlineReason, also);
  const headline = describeCap(headlineReason, skipped, oversizedFiles, ignoreAction(generatedFolders));
  return `${WORKSPACE_RESTORE_FAILURE_MESSAGE_PREFIX}: ${headline.cause}. ${headline.action}.${also} Send a new message once that is fixed.`;
}

/**
 * The chat context is Studio's own per-chat provider state, not the designer's
 * project tree. The project wording ("your project file X is 84 MB — remove or
 * shrink it") would name an internal path the designer cannot find, let alone
 * act on, so this root gets its own cause and its own action.
 *
 * Every chat allocates a fresh context directory, so starting a new chat really
 * does clear the condition — this is an action, not a consolation.
 *
 * The exact cap sizes are omitted on purpose: unlike the project tree, a designer
 * cannot inspect or count this directory, so a number here explains nothing.
 */
function chatContextCapMessage(reason: WorkspaceRestoreCapReason, also: string): string {
  return `${WORKSPACE_RESTORE_FAILURE_MESSAGE_PREFIX}: this chat's saved context is over Studio's ${CAP_LABELS[reason]} limit, so it could not be loaded.${also} Start a new chat in this project to continue.`;
}

/**
 * Dependency and build folders are what push a project over the count caps;
 * the project's own ignore list is the fix the user can make in Files. When
 * the project has well-known generated folders, name them as copy-paste
 * entries; otherwise fall back to generic examples.
 */
function ignoreAction(generatedFolders: readonly string[]): string {
  if (generatedFolders.length === 0) {
    return `Add folders you don't need (like generated/ or tmp/) to "ignore" in ${DEV_SERVER_CONFIG_FILE}`;
  }
  const entries = generatedFolders.map((name) => JSON.stringify(`${name}/`)).join(", ");
  return `To skip the generated folders it has, add them to "ignore" in ${DEV_SERVER_CONFIG_FILE}: ${entries}`;
}

const CAP_LABELS: Record<WorkspaceRestoreCapReason, string> = {
  oversized: "per-file size",
  entry_count_cap: "total files and folders",
  directory_count_cap: "folder count",
};

function describeCap(
  reason: WorkspaceRestoreCapReason,
  skipped: Record<string, number>,
  oversizedFiles: readonly WorkspaceBridgeOversizedFile[],
  ignoreHint: string,
): { cause: string; action: string } {
  switch (reason) {
    case "oversized":
      return describeOversized(skipped, oversizedFiles);
    // The traversal aborts AT the entry cap, so the exact total is unknown here
    // without a second full scan. "More than <cap>" is what the worker actually
    // observed; inventing a precise count would be a guess.
    case "entry_count_cap":
      return {
        cause: `your project has more than ${count(MAX_BRIDGE_SCANNED_ENTRIES)} files and folders`,
        action: ignoreHint,
      };
    case "directory_count_cap":
      return {
        cause: `your project has more than ${count(MAX_BRIDGE_DIRECTORIES)} folders`,
        action: ignoreHint,
      };
  }
}

function describeOversized(
  skipped: Record<string, number>,
  oversizedFiles: readonly WorkspaceBridgeOversizedFile[],
): { cause: string; action: string } {
  const limit = megabytes(MAX_BRIDGE_FILE_BYTES);
  const total = skipped.oversized ?? oversizedFiles.length;
  const largest = [...oversizedFiles].sort((left, right) => (right.size ?? 0) - (left.size ?? 0))[0];
  if (!largest) {
    return { cause: `a project file is above the ${limit} per-file limit`, action: "Remove or shrink it" };
  }
  const size = typeof largest.size === "number" ? megabytes(largest.size) : null;
  if (total > 1) {
    const largestClause = size ? `the largest being "${largest.path}" at ${size}` : `including "${largest.path}"`;
    return {
      cause: `${count(total)} project files are above the ${limit} per-file limit, ${largestClause}`,
      action: "Remove or shrink them",
    };
  }
  return {
    cause: size
      ? `your project file "${largest.path}" is ${size}, above the ${limit} per-file limit`
      : `your project file "${largest.path}" is above the ${limit} per-file limit`,
    action: "Remove or shrink it",
  };
}

function count(value: number): string {
  return value.toLocaleString("en-US");
}

/** MiB rendered with the familiar "MB" label, matching how the caps are written. */
function megabytes(bytes: number): string {
  const value = bytes / (1024 * 1024);
  return `${Number.isInteger(value) ? value : value.toFixed(1)} MB`;
}
