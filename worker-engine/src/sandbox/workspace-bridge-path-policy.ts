// The workspace bridge's path trust boundary: which project, task-project and
// chat-context paths a pull may carry, and which host files it may delete,
// with the project's own `ignore` rules.
// Pulls first pass structural validation, then full host-rule filtering. The
// in-sandbox scanner may emit a conservative superset; every host-side reader
// of a pull — manifest, archive, baseline, deletion pass — asks these same
// questions before accepting a path.

import { isAbsolute, sep } from "node:path";
import { isProviderCredentialStorePath } from "../agent/providers/provider-credential-stores.ts";
import { isProviderStateScratchPath } from "../agent/providers/provider-state-paths.ts";
import { isIgnoredWorkspacePath } from "../agent/workspace.ts";
import { NO_WORKSPACE_IGNORE_RULES, type WorkspaceIgnoreRules } from "../agent/workspace-ignore-rules.ts";
import {
  isWorkspaceProviderCapabilityPath,
  WORKSPACE_PUSH_PROVENANCE_FILE,
} from "../agent/workspace-platform-files.ts";
import { fitsBridgePathLimits, MAX_BRIDGE_FILE_BYTES } from "./bridge-limits.ts";
import {
  parseWorkspacePullManifestEntries as parseWorkspacePullManifestEntryProtocol,
  type WorkspacePullManifestParseResult,
  type WorkspacePullRootKind,
} from "./workspace-pull-delta.ts";

/**
 * Normalize a `find .` output line to a clean workspace-relative posix path:
 * strip the leading `./` and unify separators. Used by BOTH the copy loop and
 * the deletion enumeration so they agree on path shape (a mismatch here would
 * make every host file look "deleted" and wipe the workspace).
 */
export function normalizeFindPath(line: string): string {
  return line.replace(/^\.\//, "").split(sep).join("/");
}

export function parseWorkspacePullManifestEntries(
  raw: Buffer,
  rootKind: WorkspacePullRootKind = "project",
  projectIgnore: WorkspaceIgnoreRules = NO_WORKSPACE_IGNORE_RULES,
): WorkspacePullManifestParseResult {
  const parsed = parseWorkspacePullManifestEntryProtocol(
    raw,
    rootKind,
    (path, kind) => normalizeFindPath(path) === path && isWorkspacePullPathSafe(path, kind),
  );
  if (!parsed.ok || (rootKind !== "project" && rootKind !== "task_project")) return parsed;
  const entries = parsed.entries.filter((entry) => isWorkspacePullPathAllowed(entry.path, rootKind, projectIgnore));
  return entries.length === parsed.entries.length ? parsed : { ok: true, entries, protocolEntries: parsed.entries };
}

export function parseWorkspacePullManifest(raw: Buffer, rootKind: WorkspacePullRootKind = "project"): string[] | null {
  const result = parseWorkspacePullManifestEntries(raw, rootKind);
  return result.ok ? result.entries.map((entry) => entry.path) : null;
}

function isSafeArchivePath(path: string): boolean {
  if (!path || isAbsolute(path) || path.includes("\\") || path.includes("\0")) return false;
  const segments = path.split("/");
  return !segments.some((segment) => segment === "" || segment === "." || segment === "..");
}

/**
 * Structural trust check only; project ignore is a host filter, not malformed input.
 * Any folder depth is admitted; the path's byte length is what a sandbox can hold.
 */
export function isWorkspacePullPathSafe(path: string, rootKind: WorkspacePullRootKind = "project"): boolean {
  if (!isSafeArchivePath(path) || !fitsBridgePathLimits(path)) return false;
  const segments = path.split("/");
  if (rootKind === "chat_context") {
    return (
      !segments.includes("node_modules") &&
      path !== WORKSPACE_PUSH_PROVENANCE_FILE &&
      !isProviderStateScratchPath(path) &&
      !isProviderCredentialStorePath(path) &&
      !isWorkspaceProviderCapabilityPath(path)
    );
  }
  return true;
}

/**
 * `projectIgnore` is the same project rule set the scanner received for this
 * pull. Every project path follows that rule set.
 */
export function isWorkspacePullPathAllowed(
  path: string,
  rootKind: WorkspacePullRootKind = "project",
  projectIgnore: WorkspaceIgnoreRules = NO_WORKSPACE_IGNORE_RULES,
): boolean {
  if (!isWorkspacePullPathSafe(path, rootKind)) return false;
  if (rootKind === "project" || rootKind === "task_project") {
    return !isIgnoredWorkspacePath(path, projectIgnore);
  }
  return true;
}

/** Structural directory trust check only; ignored directories are filtered later. */
export function isWorkspacePullDirectorySafe(path: string, rootKind: WorkspacePullRootKind): boolean {
  if (rootKind !== "project" && rootKind !== "task_project") return false;
  return isSafeArchivePath(path) && fitsBridgePathLimits(path);
}

export function isWorkspacePullDirectoryAllowed(
  path: string,
  rootKind: WorkspacePullRootKind,
  projectIgnore: WorkspaceIgnoreRules,
): boolean {
  return isWorkspacePullDirectorySafe(path, rootKind) && !isIgnoredWorkspacePath(path, projectIgnore, true);
}

export function isWorkspaceProjectBridgePath(
  path: string,
  projectIgnore: WorkspaceIgnoreRules = NO_WORKSPACE_IGNORE_RULES,
): boolean {
  return !isIgnoredWorkspacePath(path, projectIgnore);
}

/** A push-provenance entry names a path this bridge would itself carry. */
export function isSafeProvenancePath(path: string, rootKind: WorkspacePullRootKind): boolean {
  const segments = path.split("/");
  return (
    path.length > 0 &&
    !path.startsWith("/") &&
    !path.includes("\\") &&
    !segments.some((segment) => segment === "" || segment === "." || segment === "..") &&
    normalizeFindPath(path) === path &&
    isWorkspacePullPathAllowed(path, rootKind)
  );
}

/**
 * Decide which host files to remove because the agent deleted (or renamed) them
 * in the sandbox this turn. Pure: given the host file list and the COMPLETE set
 * of sandbox-side relative paths, a host file that was pushable (non-ignored,
 * within the per-file cap) but is now absent from the sandbox was deleted by the
 * agent. Renames surface as an old path absent + a new path present.
 *
 * The caller must supply only a complete, validated sandbox manifest. Transfer
 * Push caps are checked by the caller before this comparison. A baseline from
 * an incomplete push is not authoritative because it may include paths that
 * were observed on the host but never reached the sandbox.
 */
export function computeHostDeletions(input: {
  hostFiles: readonly { path: string; size: number }[];
  sandboxRelPaths: string[];
  /** Rel paths whose push failed this turn — absent from the sandbox for reasons other than agent deletion. */
  pushFailedRelPaths?: string[];
  /** This pull's project rules: an ignored path is never pushable, so never deleted. */
  projectIgnore?: WorkspaceIgnoreRules;
}): { toDelete: string[]; skippedTruncated: boolean } {
  const projectIgnore = input.projectIgnore ?? NO_WORKSPACE_IGNORE_RULES;
  const pushable = input.hostFiles.filter(
    (f) => f.size <= MAX_BRIDGE_FILE_BYTES && isWorkspaceProjectBridgePath(f.path, projectIgnore),
  );
  const pushFailed = new Set(input.pushFailedRelPaths ?? []);
  const present = new Set(input.sandboxRelPaths);
  const toDelete = pushable.filter((f) => !present.has(f.path) && !pushFailed.has(f.path)).map((f) => f.path);
  return { toDelete, skippedTruncated: false };
}
