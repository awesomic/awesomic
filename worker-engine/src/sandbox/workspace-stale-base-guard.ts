import { createHash } from "node:crypto";
import { matchesWorkspaceIgnoreRules, type WorkspaceIgnoreRules } from "../agent/workspace-ignore-rules.ts";
import type { WorkspaceBaselineLostRecovery, WorkspaceBaselineLostReport } from "./workspace-baseline-lost-recovery.ts";

/**
 * A non-turn writer (an upload, a site tool, an attachment) created this path
 * inside the pull's snapshot-to-write window, so the exclusive create lost.
 *
 * Every other change made elsewhere since this turn pushed is overwritten:
 * the later save wins and the pull lists the path instead of refusing it.
 */
export class WorkspaceStaleBaseOverwriteError extends Error {
  readonly path: string;
  constructor(path: string) {
    super(`Refusing to overwrite ${path}: it changed on the host after this turn pushed`);
    this.name = "WorkspaceStaleBaseOverwriteError";
    this.path = path;
  }
}

/** True when `error` is the guard's deliberate refusal, not a transport fault. */
export function isWorkspaceStaleBaseOverwrite(error: unknown): boolean {
  return error instanceof WorkspaceStaleBaseOverwriteError;
}

/**
 * What `writeFile` returns when it withheld a write because the agent never
 * changed the file: the sandbox still holds exactly the pushed bytes, so there
 * is no edit of this turn's to land and no conflict to tell the user about.
 */
export const WORKSPACE_PULL_UNCHANGED_SINCE_PUSH = "unchanged_since_push" as const;

/**
 * The one place a pull decides "did something else change this path under us".
 *
 * Extracted from `file-bridge.ts` so the decision is REACHABLE from a test
 * rather than re-implemented by one.
 *
 * The rule has two halves:
 *
 *  1. Content/presence: the path disappeared or its bytes no longer match
 *     what this turn PUSHED, so somebody else changed it. The pull still
 *     writes (the later save wins) and names the path to the user.
 *  2. Position: after this pull writes a path, that exact content becomes the
 *     expected host state for its next convergence round. A sibling can still
 *     edit or delete the file while the next remote page is loading, so an
 *     accepted decision cannot be cached forever. Only a lost exclusive create
 *     (`conflictsAfterWriteFailure`) is refused; a resend of that path
 *     loses the same exclusive create again, so the refusal holds every round.
 */
export class WorkspaceStaleBaseGuard {
  private readonly expectedDigestByPath: Map<string, string>;
  private readonly pushDigestByPath: ReadonlyMap<string, string>;
  private readonly baselineEnumeratedEveryPath: boolean;
  private readonly pushIgnore: WorkspaceIgnoreRules;

  /**
   * `baselineEnumeratedEveryPath` must be the push baseline's own
   * `selectionComplete`. Only a complete enumeration lets absence from
   * `pushDigestByPath` mean "this path did not exist when we pushed"; under a
   * partial or missing baseline the same absence means "we never looked".
   *
   * `pushIgnore` is the project `ignore` rule set that push enumerated under.
   * Even a complete selection never looked at a path those rules excluded, so
   * a host copy there is not a sibling's new file: it was simply never pushed.
   */
  constructor(
    pushDigestByPath: ReadonlyMap<string, string>,
    baselineEnumeratedEveryPath: boolean,
    pushIgnore: WorkspaceIgnoreRules,
  ) {
    this.expectedDigestByPath = new Map(pushDigestByPath);
    this.pushDigestByPath = new Map(pushDigestByPath);
    this.baselineEnumeratedEveryPath = baselineEnumeratedEveryPath;
    this.pushIgnore = pushIgnore;
  }

  /** Did the push enumeration look at this path, so its absence means "did not exist"? */
  private pushEnumerated(path: string): boolean {
    return this.baselineEnumeratedEveryPath && !matchesWorkspaceIgnoreRules(path, this.pushIgnore);
  }

  /**
   * True when this write would replace a change made elsewhere since push: a
   * sibling's edit, deletion, or newly created file. The caller still writes
   * (the later save wins) and lists the path; this only answers the question.
   */
  conflicts(path: string, priorContent: Buffer | undefined): boolean {
    const expectedDigest = this.expectedDigestByPath.get(path);
    // An expected digest plus no current host copy means a sibling deleted it.
    // Differing bytes mean a sibling edited it.
    //
    // No expected digest under a complete baseline, for a path the push's
    // ignore rules admitted, means the path did not exist at push time, so a
    // host copy standing there now is a sibling's brand new file. Under an
    // incomplete baseline that same absence proves nothing, so the guard stays
    // out of it.
    return expectedDigest === undefined
      ? this.pushEnumerated(path) && priorContent !== undefined
      : priorContent === undefined || sha256Hex(priorContent) !== expectedDigest;
  }

  /**
   * True when the sandbox copy is byte-identical to what this turn pushed, so
   * the agent never touched it. A sibling that edited or deleted such a file
   * owns the only change; the pull re-sending the untouched copy is not a
   * conflict and must neither overwrite the host nor name the file to the user.
   */
  unchangedSincePush(path: string, content: Buffer): boolean {
    const pushDigest = this.pushDigestByPath.get(path);
    return pushDigest !== undefined && sha256Hex(content) === pushDigest;
  }

  /**
   * The one refusal a pull keeps, for the window `conflicts` cannot see.
   *
   * `conflicts` judges a path against the host snapshot the pull took before it
   * asked the sandbox for an archive. A sibling chat that creates the file AFTER
   * that snapshot is invisible to it: the path carries no push digest and no
   * prior host copy, so the guard reads "this turn created it" and allows the
   * write. The kernel then settles it — a path with no host copy at snapshot
   * time is written by `writeFileExclusiveInDirectoryAt`, whose no-replace
   * publish returns `EEXIST` precisely because somebody else got there first.
   * Nothing was written, so the sibling's bytes are already safe; what was
   * missing is the attribution. Left as a generic error it counts as
   * `transfer_failed`, which keeps the file out of the user's conflict notice
   * and withholds every unrelated host-side deletion for the whole turn.
   *
   * Two conditions keep this exact. `hadPriorHostCopy`: a path the pull DID see
   * is written through the identity-bound replace, never the exclusive create,
   * so `EEXIST` from it is a different fault and stays an error. And a complete
   * push enumeration, for the same reason `conflicts` requires one — without it
   * the guard cannot say the host copy belongs to a sibling rather than to a
   * tree it never looked at, and the pull keeps reporting the failed write.
   */
  conflictsAfterWriteFailure(path: string, error: unknown, hadPriorHostCopy: boolean): boolean {
    if (!this.pushEnumerated(path) || hadPriorHostCopy) return false;
    return (error as NodeJS.ErrnoException | null | undefined)?.code === "EEXIST";
  }

  /** Advance the expected host state only after the snapshot-bound write succeeds. */
  recordSuccessfulWrite(path: string, content: Buffer): void {
    this.expectedDigestByPath.set(path, sha256Hex(content));
  }
}

/** The paths a project pull's write decisions must name to the chat. */
export interface WorkspacePullWriteReport extends WorkspaceBaselineLostReport {
  staleBaseConflictPaths?: string[];
}

/**
 * The `writeFile` a project pull hands to convergence: every per-file
 * decision -- keep a sibling's newer save, refuse a lost exclusive create,
 * judge a baseline-lost recovery -- around the snapshot-bound `write`.
 */
export function createWorkspacePullWriter<
  File extends { path: string; content: Buffer },
  Prior extends { content: Buffer },
  Result,
>(input: {
  staleBaseGuard: WorkspaceStaleBaseGuard;
  baselineLost: WorkspaceBaselineLostRecovery | null;
  write: (rootFd: number, file: File, prior: Prior | undefined) => Result;
}): {
  writeFile: (
    rootFd: number,
    file: File,
    prior: Prior | undefined,
  ) => Result | typeof WORKSPACE_PULL_UNCHANGED_SINCE_PUSH;
  report: () => WorkspacePullWriteReport;
} {
  const { staleBaseGuard, baselineLost } = input;
  const staleBaseConflictPaths = new Set<string>();
  const writeFile = (rootFd: number, file: File, prior: Prior | undefined) => {
    const decision =
      baselineLost && prior && !prior.content.equals(file.content)
        ? baselineLost.decide(file.path, file.content, prior.content)
        : null;
    if (decision === "keep") throw new WorkspaceStaleBaseOverwriteError(file.path);
    if (decision === WORKSPACE_PULL_UNCHANGED_SINCE_PUSH) return decision;
    const changedElsewhere = staleBaseGuard.conflicts(file.path, prior?.content);
    // A sibling changed the file, but the agent did not: the sandbox is
    // re-sending the pushed copy. Keep the sibling's version silently.
    if (changedElsewhere && staleBaseGuard.unchangedSincePush(file.path, file.content)) {
      return WORKSPACE_PULL_UNCHANGED_SINCE_PUSH;
    }
    // Otherwise the later save wins; the replaced version stays in Files history.
    let result: Result;
    try {
      result = input.write(rootFd, file, prior);
    } catch (error) {
      // A sibling chat that created the file after this pull's host
      // snapshot is invisible to the guard, but not to the kernel: the
      // exclusive create loses the race and writes nothing.
      if (staleBaseGuard.conflictsAfterWriteFailure(file.path, error, prior !== undefined)) {
        staleBaseConflictPaths.add(file.path);
        throw new WorkspaceStaleBaseOverwriteError(file.path);
      }
      throw error;
    }
    staleBaseGuard.recordSuccessfulWrite(file.path, file.content);
    if (decision === "write") baselineLost?.recordWritten(file.path);
    return result;
  };
  const report = (): WorkspacePullWriteReport => ({
    ...(staleBaseConflictPaths.size > 0 ? { staleBaseConflictPaths: [...staleBaseConflictPaths].sort() } : {}),
    ...baselineLost?.report(),
  });
  return { writeFile, report };
}

function sha256Hex(content: Buffer): string {
  // Must stay the algorithm `WORKSPACE_PUSH_DIGEST_ALGORITHM` (`file-bridge.ts`)
  // produced the push digests with. Imported by value rather than by symbol on
  // purpose: `file-bridge.ts` imports this module, so a symbol import would
  // close a cycle. `stale-base-overwrite.test.ts` pins the two together.
  return createHash("sha256").update(content).digest("hex");
}
