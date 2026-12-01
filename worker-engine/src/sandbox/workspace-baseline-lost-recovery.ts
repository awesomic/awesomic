import { createHash } from "node:crypto";
import { foldProjectPath } from "../workspace-rollout/workspace-project-files-projection.ts";
import { WORKSPACE_PULL_UNCHANGED_SINCE_PUSH } from "./workspace-stale-base-guard.ts";

/** Files stores each version's digest as sha256 hex; `listRecoveryPathHistories` reads them. */
const FILES_VERSION_DIGEST_ALGORITHM = "sha256";

/** One path's Files history, as a baseline-lost recovery needs it. */
export interface WorkspaceBaselineLostPathHistory {
  /** The version current when the turn started and every later one: whatever the push could have copied. */
  pushable: ReadonlySet<string>;
  /** Every recorded version: a host copy among them can be restored from Files after it is replaced. */
  restorable: ReadonlySet<string>;
}

/**
 * Crash recovery of a project's shared tree whose push baseline was lost: the
 * Files history of each path, keyed by `foldProjectPath`. A path without an
 * entry has no history recovery can judge by.
 */
export type WorkspaceBaselineLostDigests = ReadonlyMap<string, WorkspaceBaselineLostPathHistory>;

/**
 * Looks up the history of exactly the paths a recovery pull may replace (the
 * sandbox manifest's paths that exist on the host), before anything is written.
 * A rejection fails the pull before any project file is written.
 */
export type WorkspaceBaselineLostHistoryLoader = (paths: readonly string[]) => Promise<WorkspaceBaselineLostDigests>;

/** The existing host files a baseline-lost recovery replaced, or kept, and must name to the chat. */
export interface WorkspaceBaselineLostReport {
  /**
   * Replaced with the agent's own bytes. Nobody could check whether another
   * chat changed them meanwhile; the replaced host copy is a Files version.
   */
  recoveredUnverifiedPaths?: string[];
  /**
   * Kept as the host has them: Files has no usable history of the path (an
   * empty file, one over the Files size cap, versions without a digest), or
   * the host copy is no Files version, so a replaced copy could not be
   * restored. The agent's copy was not saved.
   */
  recoveredKeptPaths?: string[];
}

const sha256Hex = (content: Buffer) => createHash(FILES_VERSION_DIGEST_ALGORITHM).update(content).digest("hex");

/**
 * Decides each write a baseline-lost recovery makes over an existing, differing
 * host file. Every byte the push could have sent came from a host copy, and
 * Files stores each such copy as a version of that path, so:
 *
 *  - a sandbox copy matching a version the push could have sent (current when
 *    the turn started, or later) is a stale pushed copy the agent never
 *    changed: the host keeps its bytes silently;
 *  - a path without usable history, or whose host copy is no Files version,
 *    keeps the host copy and is named: replacing it could not be undone;
 *  - any other copy is the agent's own work, an intentional revert to an
 *    older version included, and is written (the later save wins) and named.
 *
 * Paths missing on the host are not decided here: they are written as always.
 */
export class WorkspaceBaselineLostRecovery {
  private readonly unverified = new Set<string>();
  private readonly kept = new Set<string>();

  constructor(private readonly histories: WorkspaceBaselineLostDigests) {}

  decide(path: string, content: Buffer, prior: Buffer): "write" | "keep" | typeof WORKSPACE_PULL_UNCHANGED_SINCE_PUSH {
    const history = this.histories.get(foldProjectPath(path));
    if (history?.pushable.has(sha256Hex(content))) return WORKSPACE_PULL_UNCHANGED_SINCE_PUSH;
    if (!history?.restorable.has(sha256Hex(prior))) {
      this.kept.add(path);
      return "keep";
    }
    return "write";
  }

  /** Name a path only once its write succeeded. */
  recordWritten(path: string): void {
    this.unverified.add(path);
  }

  report(): WorkspaceBaselineLostReport {
    return {
      ...(this.unverified.size > 0 ? { recoveredUnverifiedPaths: [...this.unverified].sort() } : {}),
      ...(this.kept.size > 0 ? { recoveredKeptPaths: [...this.kept].sort() } : {}),
    };
  }
}
