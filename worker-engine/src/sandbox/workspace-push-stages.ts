import { join } from "node:path";
import {
  createSandboxDirectories,
  type SandboxTransferTarget,
  type WorkspaceSandboxWriteFile,
} from "./bridge-transfer.ts";
import type { WorkspaceBridgeDeletionBaselineFile, WorkspaceBridgeFailedPath } from "./file-bridge.ts";

/** One stage's transfer budget, in the bridge's own limit shape. */
export interface WorkspacePushStageLimits {
  maxFiles: number;
  maxBytes: number;
  maxDirectories: number;
}

/** What one walk of the project root hands back; the bridge's collector result satisfies it. */
interface WorkspacePushStageCollection {
  files: readonly { path: string; content: Buffer }[];
  directories: readonly { path: string }[];
}

/**
 * Copy the project root into the sandbox across as many budget-sized stages as
 * it needs.
 *
 * `maxFiles` / `maxBytes` are per-STAGE budgets (`bridge-limits.ts`), the
 * contract the persistent restore and the paged chat-context push already keep.
 * A stage that stops at one hands the rest to the next stage instead of dropping
 * it, so a project over the budget still arrives whole. Each stage re-walks the
 * tree and selects only paths no earlier stage settled (written, or matched by
 * a trusted digest). The final walk alone reports what could not be copied at
 * all — oversized, unreadable, too deep — so an early stage's budget stop that a
 * later stage cleared leaves no `total_cap` / `file_count_cap` residue.
 *
 * The first stage keeps `firstStageLimits` (what the caller's earlier roots
 * left); every later stage gets the full `stageLimits`.
 *
 * The returned baseline is what the sandbox was given — every settled path and
 * nothing else. A candidate a stage's budget cut is not in the sandbox, so it
 * must never reach the baseline: the pull reads that baseline as "the agent had
 * this and removed it" and deletes the path from the user's project.
 *
 * Every stage must settle a path no earlier stage settled. The host's path set
 * is finite, so the walk ends; a stage whose whole budget went to resending a
 * path another chat keeps rewriting reports its cap instead of looping on it.
 */
export async function pushProjectRootInStages<C extends WorkspacePushStageCollection>(input: {
  sb: SandboxTransferTarget;
  sandboxProjectRoot: string;
  firstStageLimits: WorkspacePushStageLimits;
  stageLimits: WorkspacePushStageLimits;
  /** Host-trusted digests of what the sandbox already holds (incremental push only). */
  trustedDigests: ReadonlyMap<string, string> | undefined;
  /** The push's content digest, so the baseline and the trusted digests use one algorithm. */
  digest: (content: Buffer) => string;
  /** The push's running histogram; receives digest matches, directory failures, and the final walk's counters. */
  skipped: Record<string, number>;
  /** The push's running failed paths; receives directory failures. The caller adds the final walk's own. */
  failedPaths: WorkspaceBridgeFailedPath[];
  assertWriteAllowed?: () => void;
  collect: (
    stageSkipped: Record<string, number>,
    limits: WorkspacePushStageLimits,
    shouldSelect: (file: { path: string; content: Buffer }) => boolean,
  ) => C;
  queueWrite: (write: WorkspaceSandboxWriteFile) => Promise<void>;
}): Promise<{ finalStage: C; baseline: WorkspaceBridgeDeletionBaselineFile[] }> {
  // Path -> the digest of the bytes this push settled for it. A digest, not a
  // bare set: a sibling chat can edit a file after an early stage already sent
  // it, and a later walk that skipped it unconditionally would leave the sandbox
  // holding bytes the host no longer has. The restore path's selector already
  // works this way; this is the same rule.
  const settledDigests = new Map<string, string>();
  const baseline = new Map<string, WorkspaceBridgeDeletionBaselineFile>();
  const attemptedDirectories = new Set<string>();
  let limits = input.firstStageLimits;
  while (true) {
    const stageSkipped: Record<string, number> = {};
    // How many paths this stage settled that no earlier stage had. Progress is
    // counted in those alone: resending a path the host changed again keeps the
    // sandbox honest but moves nothing towards the paths still waiting for
    // budget, and an early-sorted file another chat rewrites between stages can
    // take the whole budget every time.
    let newlySettled = 0;
    // Every candidate this stage digested, promoted into the baseline only once
    // the stage settles it. A candidate the budget then cut never reached the
    // sandbox, and a later walk may no longer find it on the host.
    const stageCandidates = new Map<string, WorkspaceBridgeDeletionBaselineFile>();
    const settle = (entry: WorkspaceBridgeDeletionBaselineFile) => {
      if (!settledDigests.has(entry.path)) newlySettled++;
      settledDigests.set(entry.path, entry.digest);
      baseline.set(entry.path, entry);
    };
    const stage = input.collect(stageSkipped, limits, (file) => {
      const digest = input.digest(file.content);
      // Settled with these exact bytes: nothing to resend. Settled with other
      // bytes: the host changed it since, so select it again and let the newer
      // content replace both the sandbox copy and the baseline entry.
      if (settledDigests.get(file.path) === digest) return false;
      const entry = { path: file.path, size: file.content.byteLength, digest };
      if (input.trustedDigests?.get(file.path) === digest) {
        settle(entry);
        input.skipped.digest_match = (input.skipped.digest_match ?? 0) + 1;
        return false;
      }
      stageCandidates.set(file.path, entry);
      return true;
    });
    // The whole fan-out completes before this stage's file writes, so every
    // parent still exists by the time its children are queued.
    const stageDirectories = stage.directories.filter((directory) => !attemptedDirectories.has(directory.path));
    for (const directory of stageDirectories) attemptedDirectories.add(directory.path);
    const created = await createSandboxDirectories(
      input.sb,
      stageDirectories.map((directory) => ({
        path: directory.path,
        absolutePath: join(input.sandboxProjectRoot, directory.path),
      })),
      { assertWriteAllowed: input.assertWriteAllowed },
    );
    for (const path of created.failedPaths) {
      input.skipped.directory_transfer_failed = (input.skipped.directory_transfer_failed ?? 0) + 1;
      input.failedPaths.push({ root: "project", path, reason: "directory_transfer_failed" });
    }
    for (const file of stage.files) {
      const entry = stageCandidates.get(file.path);
      // The collector only returns files it offered to `shouldSelect`, so this
      // never fires. It stays a throw rather than a skip: a settled path with no
      // baseline entry would silently drop a real deletion authorization.
      if (!entry) throw new Error(`workspace push stage wrote ${file.path} without selecting it`);
      settle(entry);
      await input.queueWrite({
        path: join(input.sandboxProjectRoot, file.path),
        content: file.content,
        sourcePath: { root: "project", path: file.path },
        failedPath: { root: "project", path: file.path, reason: "transfer_failed" },
      });
    }
    const stoppedAtBudget = (stageSkipped.total_cap ?? 0) + (stageSkipped.file_count_cap ?? 0) > 0;
    // A full-budget stage that settled nothing new got no closer to the paths
    // its budget cut, and the next stage would repeat it, so the walk ends there
    // and reports the cap. Never spin.
    if (!stoppedAtBudget || (newlySettled === 0 && limits === input.stageLimits)) {
      for (const [reason, count] of Object.entries(stageSkipped)) {
        input.skipped[reason] = (input.skipped[reason] ?? 0) + count;
      }
      return { finalStage: stage, baseline: [...baseline.values()] };
    }
    limits = input.stageLimits;
  }
}
