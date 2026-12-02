// Host-side baseline snapshot for the workspace pull delta protocol.
//
// The delta protocol needs to tell the sandbox which paths the host already
// holds, so the sandbox archive can omit unchanged content. That snapshot is
// content-independent: only path, size, and digest cross the boundary, so its
// memory is bounded by the manifest ceiling rather than by the aggregate bytes
// the workspace holds. Traversal stays descriptor-bound throughout — every
// child is opened relative to its enumerated parent fd, and each file's
// identity is re-stated after hashing so a mid-scan swap is rejected instead of
// silently baselined.

import { createHash } from "node:crypto";
import { closeSync, fstatSync, readSync } from "node:fs";
import { forEachDirectoryNameAt, openEnumeratedDirectoryChildFd, openFileForReadAt } from "../agent/directory-fd.ts";
import { isProviderStateScratchPath } from "../agent/providers/provider-state-paths.ts";
import { isIgnoredWorkspacePath } from "../agent/workspace.ts";
import {
  matchesWorkspaceIgnoreRules,
  NO_WORKSPACE_IGNORE_RULES,
  type WorkspaceIgnoreRules,
} from "../agent/workspace-ignore-rules.ts";
import { isWorkspaceProviderCapabilityPath } from "../agent/workspace-platform-files.ts";
import type { SandboxHandle } from "./backend.ts";
import { fitsBridgePathLimits, MAX_BRIDGE_SCANNED_ENTRIES } from "./bridge-limits.ts";
import { bump } from "./bridge-transfer.ts";
import {
  compareWorkspacePullPaths,
  serializeWorkspacePullBaselineEntries,
  type WorkspacePullBaselineEntry,
  type WorkspacePullRootKind,
} from "./workspace-pull-delta.ts";

const HASH_CHUNK_BYTES = 64 * 1024;

class BaselineScanBudgetError extends Error {}

/** Path order shared by the serializer, the provenance builder, and the lookup below. */
function byPath(left: WorkspacePullBaselineEntry, right: WorkspacePullBaselineEntry): number {
  return compareWorkspacePullPaths(left.path, right.path);
}

function hashOpenFile(fileFd: number): string {
  const hash = createHash("sha256");
  const chunk = Buffer.allocUnsafe(HASH_CHUNK_BYTES);
  let offset = 0;
  while (true) {
    const bytesRead = readSync(fileFd, chunk, 0, chunk.byteLength, offset);
    if (bytesRead === 0) return hash.digest("hex");
    hash.update(chunk.subarray(0, bytesRead));
    offset += bytesRead;
  }
}

export interface WorkspacePullBaselineScan {
  files: WorkspacePullBaselineEntry[];
  selectionComplete: boolean;
}

export interface WorkspacePullBaselinePolicy {
  /** Same predicate the archive parser applies, injected so the bridge stays its owner. */
  pathIsAllowed: (path: string, rootKind: WorkspacePullRootKind) => boolean;
}

interface BaselineFrame {
  fd: number;
  path: string;
  owned: boolean;
}

function collectBaselineRootAt(
  rootFd: number,
  rootKind: WorkspacePullRootKind,
  skipped: Record<string, number>,
  scanBudget: { remaining: number },
  policy: WorkspacePullBaselinePolicy,
  projectIgnore: WorkspaceIgnoreRules = NO_WORKSPACE_IGNORE_RULES,
): WorkspacePullBaselineScan {
  const files: WorkspacePullBaselineEntry[] = [];
  const stack: BaselineFrame[] = [{ fd: rootFd, path: "", owned: false }];
  let selectionComplete = true;
  try {
    while (stack.length > 0) {
      const frame = stack.pop();
      if (!frame) break;
      try {
        const names: string[] = [];
        forEachDirectoryNameAt(frame.fd, (name) => {
          if (scanBudget.remaining <= 0) throw new BaselineScanBudgetError();
          scanBudget.remaining--;
          names.push(name);
        });
        names.sort();
        for (const name of names) {
          const path = frame.path ? `${frame.path}/${name}` : name;
          if (rootKind === "project" && isIgnoredWorkspacePath(path, projectIgnore)) continue;
          if (
            rootKind === "chat_context" &&
            (isProviderStateScratchPath(path) || isWorkspaceProviderCapabilityPath(path))
          ) {
            continue;
          }
          const childFd = openEnumeratedDirectoryChildFd(frame.fd, name);
          if (childFd !== null) {
            if (rootKind === "project" && isIgnoredWorkspacePath(path, projectIgnore, true)) {
              closeSync(childFd);
              continue;
            }
            // Any depth is walked. A folder too long for a sandbox root is
            // excluded with its subtree, exactly as the push walk excludes it
            // (and counts it), so this baseline never names a path the
            // sandbox could not hold.
            if (!fitsBridgePathLimits(path)) {
              closeSync(childFd);
              continue;
            }
            stack.push({ fd: childFd, path, owned: true });
            continue;
          }
          if (!policy.pathIsAllowed(path, rootKind) || matchesWorkspaceIgnoreRules(path, projectIgnore)) continue;
          const fileFd = openFileForReadAt(frame.fd, name);
          if (fileFd === null) {
            bump(skipped, "read_failed");
            selectionComplete = false;
            continue;
          }
          try {
            const before = fstatSync(fileFd);
            if (!before.isFile() || before.nlink !== 1) {
              bump(skipped, "read_failed");
              selectionComplete = false;
              continue;
            }
            const digest = hashOpenFile(fileFd);
            const after = fstatSync(fileFd);
            if (
              before.dev !== after.dev ||
              before.ino !== after.ino ||
              before.size !== after.size ||
              before.mtimeMs !== after.mtimeMs ||
              before.ctimeMs !== after.ctimeMs
            ) {
              bump(skipped, "read_failed");
              selectionComplete = false;
              continue;
            }
            files.push({ path, size: after.size, digest });
          } finally {
            closeSync(fileFd);
          }
        }
      } finally {
        if (frame.owned) closeSync(frame.fd);
      }
    }
  } catch (error) {
    for (const frame of stack) if (frame.owned) closeSync(frame.fd);
    if (!(error instanceof BaselineScanBudgetError)) throw error;
    bump(skipped, "entry_count_cap");
    selectionComplete = false;
  }
  return { files, selectionComplete };
}

export interface ProjectPullBaselineOptions {
  workspaceRootFd: number;
  skipped: Record<string, number>;
  policy: WorkspacePullBaselinePolicy;
  /** The pull's project rules apply to the whole project tree. */
  projectIgnore?: WorkspaceIgnoreRules;
}

/**
 * One project-root baseline covering the workspace tree, sorted by path and
 * sharing the bridge scan budget.
 */
export function collectProjectPullBaseline(options: ProjectPullBaselineOptions): WorkspacePullBaselineScan {
  const { workspaceRootFd, skipped, policy } = options;
  const scanBudget = { remaining: MAX_BRIDGE_SCANNED_ENTRIES };
  const root = collectBaselineRootAt(workspaceRootFd, "project", skipped, scanBudget, policy, options.projectIgnore);
  return { files: root.files.sort(byPath), selectionComplete: root.selectionComplete };
}

/**
 * Digest-only baseline for the active chat-context root. Unlike the regular
 * content snapshot, this is bounded by the manifest scan ceiling rather than
 * one page's file/byte caps, so an already-large provider context can resume.
 */
export function collectChatContextPullBaseline(
  contextRootFd: number,
  skipped: Record<string, number>,
  policy: WorkspacePullBaselinePolicy,
): WorkspacePullBaselineScan {
  return collectBaselineRootAt(
    contextRootFd,
    "chat_context",
    skipped,
    { remaining: MAX_BRIDGE_SCANNED_ENTRIES },
    policy,
  );
}

/** Membership test over a path-sorted baseline, without materializing a second index. */
export function workspacePullBaselineHasPath(files: readonly WorkspacePullBaselineEntry[], path: string): boolean {
  let low = 0;
  let high = files.length - 1;
  while (low <= high) {
    const middle = Math.floor((low + high) / 2);
    const candidate = files[middle]?.path;
    if (candidate === path) return true;
    if (candidate !== undefined && compareWorkspacePullPaths(candidate, path) < 0) low = middle + 1;
    else high = middle - 1;
  }
  return false;
}

/**
 * Publish the host baseline into the sandbox for one pull round. A baseline the
 * host could not fully state, or could not serialize inside the protocol
 * ceilings, is simply not written: the sandbox then sends whole content instead
 * of a delta, so an unwritable baseline degrades throughput, never correctness.
 */
export async function writeWorkspacePullBaseline(input: {
  sandbox: Pick<SandboxHandle, "writeFile">;
  path: string;
  rootKind: WorkspacePullRootKind;
  identity: string;
  files: readonly WorkspacePullBaselineEntry[];
  complete: boolean;
  pathIsAllowed: (path: string, rootKind: WorkspacePullRootKind) => boolean;
  skipped: Record<string, number>;
}): Promise<boolean> {
  if (!input.complete) {
    bump(input.skipped, "delta_baseline_untrusted");
    return false;
  }
  const bytes = serializeWorkspacePullBaselineEntries({
    rootKind: input.rootKind,
    identity: input.identity,
    files: input.files,
    pathIsAllowed: input.pathIsAllowed,
  });
  try {
    if (!bytes) throw new Error("workspace pull baseline exceeded its protocol ceilings");
    await input.sandbox.writeFile(input.path, bytes);
    return true;
  } catch {
    bump(input.skipped, "delta_baseline_unavailable");
    return false;
  }
}
