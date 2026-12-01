// Bounded convergence rounds for the workspace pull delta protocol.
//
// One archive can only carry the bridge's per-pull content budget. When the
// sandbox reports that its selection was truncated, the host applies that
// page and asks the immutable sandbox plan for the next contiguous page, so a
// workspace larger than one archive still lands whole without re-enumeration.
// Rounds are capped, and a round that returns nothing ends the loop.
//
// Applying a file needs the prior host bytes so the write stays snapshot-bound.
// The initial host snapshot covers what existed before the pull; a path the
// host is known to hold but the snapshot does not is re-read from its
// descriptor instead of being written blind. "Known to hold" is the initial
// baseline plus every path this pull has already applied — a round-1 path is
// absent from the frozen round-1 baseline, so re-sending it in a later round
// would otherwise be written as a fresh create and fail on the file the pull
// itself just wrote.

import { readFileAtBoundedResult } from "../agent/directory-fd.ts";
import { createLogger } from "../shared/logger.ts";
import {
  MAX_BRIDGE_FILE_BYTES,
  MAX_WORKSPACE_PULL_CONVERGENCE_ROUNDS,
  MAX_WORKSPACE_PULL_DEADLINE_MS,
  PULL_ENUMERATION_TIMEOUT_MS,
} from "./bridge-limits.ts";
import { bump } from "./bridge-transfer.ts";
import type { DescriptorBoundBridgeFile, WorkspaceBridgeFailedPath, WorkspacePullArchiveFile } from "./file-bridge.ts";
import { workspacePullBaselineHasPath } from "./workspace-pull-baseline.ts";
import type { WorkspacePullBaselineEntry } from "./workspace-pull-delta.ts";
import { isWorkspaceStaleBaseOverwrite, WORKSPACE_PULL_UNCHANGED_SINCE_PUSH } from "./workspace-stale-base-guard.ts";

const log = createLogger("workspace-pull-convergence");

/** The pull-result surface the convergence loop reads; the bridge owns the full shape. */
export interface ConvergingWorkspacePull {
  files: WorkspacePullArchiveFile[];
  /** Safe scanner files omitted by the host ignore filter after protocol progress. */
  protocolFilteredCount?: number;
  metadata: { manifestComplete: boolean; oversized: number; selectionComplete: boolean };
}

export interface WorkspacePullConvergenceResult<TPull extends ConvergingWorkspacePull> {
  pull: TPull;
  rounds: number;
  count: number;
  bytes: number;
  /** A requested later round could not produce trustworthy archive metadata/content. */
  laterRoundIncomplete: boolean;
}

export interface WorkspacePullConvergenceInput<TPull extends ConvergingWorkspacePull> {
  workspaceRootFd: number;
  initialPull: TPull;
  /** Host files as they existed before the pull; consumed as each path is applied. */
  priorByPath: Map<string, DescriptorBoundBridgeFile>;
  /** Path-sorted baseline sent to the sandbox for the first round. */
  baselineFiles: readonly WorkspacePullBaselineEntry[];
  skipped: Record<string, number>;
  /** Caller accumulators; the loop appends project-root paths as it applies each round. */
  changedPaths: string[];
  failedPaths: WorkspaceBridgeFailedPath[];
  /** Push failures are not sandbox edits and can never be written back. */
  pushFailedPaths?: readonly string[];
  writeFile: (rootFd: number, file: WorkspacePullArchiveFile, prior: DescriptorBoundBridgeFile | undefined) => unknown;
  /** Start of the first remote project-page request, on the same monotonic clock as `now`. */
  startedAtMs?: number;
  /** Testable monotonic clock; production uses performance.now(). */
  now?: () => number;
  /** Exact page/byte envelope derived from the immutable sandbox plan. */
  operationalPlan?: { maxRounds: number; maxBytes: number };
  nextPull: (budget: { maxBytes: number; timeoutMs: number }) => Promise<TPull | null>;
}

export async function runWorkspacePullConvergence<TPull extends ConvergingWorkspacePull>(
  input: WorkspacePullConvergenceInput<TPull>,
): Promise<WorkspacePullConvergenceResult<TPull>> {
  const now = input.now ?? (() => performance.now());
  const startedAtMs = input.startedAtMs ?? now();
  const deadlineAtMs = startedAtMs + MAX_WORKSPACE_PULL_DEADLINE_MS;
  const operationalPlan = input.operationalPlan ?? {
    maxRounds: MAX_WORKSPACE_PULL_CONVERGENCE_ROUNDS,
    maxBytes: Number.MAX_SAFE_INTEGER,
  };
  const result: WorkspacePullConvergenceResult<TPull> = {
    pull: input.initialPull,
    rounds: 0,
    count: 0,
    bytes: 0,
    laterRoundIncomplete: false,
  };
  /** Paths this pull has already written; they are host content for every later round. */
  const appliedPaths = new Set<string>();
  /** Paths written or deliberately refused; each one first seen is convergence progress. */
  const settledPaths = new Set<string>();
  const changedPathsRecorded = new Set<string>(input.changedPaths);
  const pushFailedPaths = new Set(input.pushFailedPaths ?? []);
  /** Applies one round and reports how many paths it settled that no earlier round had. */
  const apply = (pull: TPull): number => {
    let newPaths = 0;
    const settle = (path: string) => {
      if (settledPaths.has(path)) return;
      settledPaths.add(path);
      newPaths++;
    };
    for (const file of pull.files) {
      if (pushFailedPaths.has(file.path)) {
        if (!settledPaths.has(file.path)) log.warn("push-failed path not written back", { path: file.path });
        settle(file.path);
        continue;
      }
      try {
        let prior = input.priorByPath.get(file.path);
        if (!prior && (appliedPaths.has(file.path) || workspacePullBaselineHasPath(input.baselineFiles, file.path))) {
          const current = readFileAtBoundedResult(input.workspaceRootFd, file.path, MAX_BRIDGE_FILE_BYTES);
          if (current.kind === "data") {
            prior = { path: file.path, content: current.data, identity: current.identity };
          } else if (current.kind === "untrusted") {
            throw new Error("workspace pull destination is not a trusted regular file");
          }
        }
        if (input.writeFile(input.workspaceRootFd, file, prior) === WORKSPACE_PULL_UNCHANGED_SINCE_PUSH) {
          // The agent never changed this file; the host keeps whatever a
          // sibling chat did to it. Nothing landed, so nothing is counted.
          settle(file.path);
          continue;
        }
        // A path can legitimately arrive in more than one round; the caller's
        // changed list names paths, so it records each one at most once.
        if (!prior?.content.equals(file.content) && !changedPathsRecorded.has(file.path)) {
          changedPathsRecorded.add(file.path);
          input.changedPaths.push(file.path);
        }
        input.priorByPath.delete(file.path);
        appliedPaths.add(file.path);
        settle(file.path);
        result.count++;
        result.bytes += file.content.byteLength;
      } catch (error) {
        // A stale-base refusal is a DECISION, not a transport fault: the write
        // was withheld on purpose because a sibling chat owns those bytes now,
        // and the user is told so by name. Counting it as `transfer_failed`
        // puts the path in `failedPaths`, and one project entry there flips
        // `projectDeletionComplete` false in `file-bridge.ts` — withholding
        // EVERY host-side project deletion for the whole turn over one file
        // this pull deliberately skipped. The caller collects the conflicting
        // paths separately; here the round simply moves on. The path is still
        // settled: a page of nothing but refusals is the plan's next slice, not
        // a repeat, and stopping on it would leave every later page unpulled.
        if (isWorkspaceStaleBaseOverwrite(error)) {
          settle(file.path);
          continue;
        }
        bump(input.skipped, "transfer_failed");
        input.failedPaths.push({ root: "project", path: file.path, reason: "transfer_failed" });
      }
    }
    result.rounds++;
    return newPaths;
  };
  apply(result.pull);
  while (
    result.rounds < operationalPlan.maxRounds &&
    result.pull.metadata.manifestComplete &&
    !result.pull.metadata.selectionComplete &&
    result.pull.metadata.oversized === 0
  ) {
    const remainingBytes = operationalPlan.maxBytes - result.bytes;
    const remainingMs = deadlineAtMs - now();
    if (remainingBytes < 0 || remainingMs <= 0) {
      bump(input.skipped, "convergence_failed");
      result.laterRoundIncomplete = true;
      break;
    }
    let nextPull: TPull | null;
    try {
      nextPull = await input.nextPull({
        // A zero-byte immutable remainder still needs file-count pages.
        maxBytes: remainingBytes === 0 ? Number.MAX_SAFE_INTEGER : remainingBytes,
        timeoutMs: Math.min(PULL_ENUMERATION_TIMEOUT_MS, remainingMs),
      });
    } catch {
      bump(input.skipped, "convergence_failed");
      result.laterRoundIncomplete = true;
      break;
    }
    // The remote command is asked to honor the remaining timeout, but the
    // caller-owned monotonic deadline is the authority. Do not apply a page
    // that arrives at or after exhaustion (for example, after timeout cleanup
    // or event-loop delay).
    if (now() >= deadlineAtMs) {
      bump(input.skipped, "convergence_failed");
      result.laterRoundIncomplete = true;
      break;
    }
    if (!nextPull) {
      result.laterRoundIncomplete = true;
      break;
    }
    const nextBytes = nextPull.files.reduce((total, file) => total + file.content.byteLength, 0);
    if (result.bytes + nextBytes > operationalPlan.maxBytes) {
      bump(input.skipped, "convergence_failed");
      result.laterRoundIncomplete = true;
      break;
    }
    result.pull = nextPull;
    // A round that settles no path no earlier round had cannot converge by
    // repeating itself, so stop here instead of spending the remaining rounds
    // on the same answer. This exits exactly like the round cap: the pull stays
    // selection-incomplete, and the caller reads that from the pull metadata.
    const settled = apply(nextPull);
    // A conservative scanner page may contain only host-ignored files. The
    // immutable protocol still advanced, so continue to later kept entries.
    if (settled === 0 && (nextPull.protocolFilteredCount ?? 0) === 0) break;
  }
  if (
    !result.pull.metadata.selectionComplete &&
    result.pull.metadata.manifestComplete &&
    result.pull.metadata.oversized === 0 &&
    result.rounds >= operationalPlan.maxRounds
  ) {
    bump(input.skipped, "convergence_failed");
    result.laterRoundIncomplete = true;
  }
  return result;
}
