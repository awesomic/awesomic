/**
 * Plain-language copy for a turn's settlement notice.
 *
 * The server sends only closed enum members, an opaque support id, and bounded
 * counts — deliberately no sentences. The public error boundary
 * (`sanitizeTaskConversationError`) rewrites any unrecognized message text into
 * one generic line on both SSE and REST, and that is how #1720's five message
 * variants became invisible. Keeping every user-facing word on this side of the
 * wire means there is nothing for that sanitizer to flatten.
 *
 * WHAT THIS COPY MAY CLAIM — each notice describes ONE reply whose settlement
 * was marked. It is not a promise about interrupted turns in general: a worker
 * that dies before the mark is written still meets the replay fence, so no
 * string here may generalize to "we always recover" or "nothing is ever lost".
 * Keep every sentence about the reply it sits under.
 *
 * Pure, so it is unit-tested apart from the component that renders it.
 */

import {
  TURN_SETTLEMENT_PUBLIC_PATH_SAMPLE_LIMIT,
  TURN_SETTLEMENT_PUBLIC_SKIP_GROUP_LIMIT,
  type TurnSettlementNotice,
  type TurnSettlementPublicSkipReason,
  type WorkspaceBridgeFailureReason,
  type WorkspaceBridgePhase,
  type WorkspaceBridgeSecondaryAction,
} from "../api/task-conversation";

export interface SettlementNoticeCopy {
  title: string;
  body: string;
  /** Safe, non-technical detail lines shown behind a "Details" disclosure. */
  details: string[];
  /** Opaque id a designer can quote to support. */
  supportId: string | null;
  /** `polite` throughout: this explains a turn, it never demands attention. */
  tone: "informational";
}

const STATE_COPY: Record<TurnSettlementNotice["state"], { title: string; body: string }> = {
  /**
   * Only reachable once recovery has claimed the turn — an ordinary in-flight
   * save projects to no notice at all, so this never flashes mid-turn.
   */
  settlement_pending: {
    title: "Still finishing this turn",
    body: "The reply above is saved. We're finishing the saving step now — you don't need to send it again.",
  },
  /**
   * Recovery finished the saving step for this reply. Naming that the AI did
   * not run again is the causal part: it is why the same reply is still here
   * and why the turn was not charged twice.
   */
  settled: {
    title: "This turn finished saving after an interruption",
    body: "The run stopped after the reply above was written. We picked the turn back up and finished saving it, without running the AI again.",
  },
  settlement_failed: {
    title: "We couldn't confirm this turn finished saving",
    body: "The reply above is saved and stays here. Some of what this turn changed may not have been saved with it.",
  },
  /**
   * The conversation ended — a new one started, the run was stopped
   * automatically, or the workspace moved — while this turn still owed saving.
   * Says what happened to THIS reply and stops there: why the conversation ended
   * is explained by the conversation, not by a per-reply notice.
   */
  archived: {
    title: "This turn was still saving when the chat ended",
    body: "The reply above is saved and stays here. The chat ended before its saving step finished, so some of what this turn changed may not have been saved with it.",
  },
};

/**
 * Where the transfer stopped, in the designer's terms. Every phrase names this
 * chat's saved context — Studio's own per-chat directory — and never the
 * designer's project files, which these phases do not describe. #1768 corrected
 * the adjacent copy for exactly this reason.
 */
const PHASE_COPY: Record<WorkspaceBridgePhase, string> = {
  host_context_enumeration: "reading this chat's saved context",
  sandbox_context_write: "sending this chat's saved context to the workspace",
  sandbox_context_archive: "collecting this chat's saved context from the workspace",
  host_context_apply: "saving this chat's context back",
  // Reads as a place, like every other phase, because the sentence is
  // "Stopped while <phase>: <reason>." The designer never needs the word
  // "sandbox" or "runtime" to understand that the workspace was gone.
  sandbox_runtime_reached: "reopening the workspace this turn ran in",
  unclassified: "moving this chat's saved context",
};

const REASON_COPY: Record<WorkspaceBridgeFailureReason, string> = {
  host_enumeration_incomplete: "not all of it could be listed",
  host_path_unreadable: "some of it couldn't be read",
  sandbox_write_failed: "some of it couldn't be written",
  sandbox_selection_incomplete: "only part of it came back",
  host_apply_failed: "it couldn't be written back",
  host_apply_rollback_failed: "it couldn't be written back, and undoing the partial write failed too",
  // States plainly that nothing came back, rather than implying a partial
  // save. "Some of what this turn changed may not have been saved" above it is
  // the conservative claim; this line is what makes it specific.
  sandbox_runtime_replaced: "it had already been rebuilt, so this turn's changes were no longer in it",
  // Read from what the workspace held, not from a rebuild signal, so it states
  // only what was seen: the turn's files were not there.
  sandbox_workspace_empty: "it no longer held any of the files this turn wrote",
  unclassified: "the exact reason wasn't captured",
};

/**
 * The refusal is a safety action taken AFTER a cause already existed, so it is
 * described as something Studio chose to do — never as the thing that went
 * wrong. Presenting it as the cause is the confusion #1801 exists to remove.
 */
const SECONDARY_COPY: Record<WorkspaceBridgeSecondaryAction, (count: number) => string> = {
  provider_replay_refused: (count) =>
    count > 1
      ? `We stopped this turn from being run again ${count} times, so it couldn't be charged twice.`
      : "We stopped this turn from being run again, so it couldn't be charged twice.",
};

const SKIP_REASON_COPY: Record<TurnSettlementPublicSkipReason, string> = {
  already_saved: "already matched the saved version",
  too_large: "too large to save",
  unavailable: "could not be read",
  not_required: "did not need to be saved as project files",
  change_not_applied: "the change was not applied",
  save_incomplete: "the save did not finish",
};

function boundedPathSample(paths: readonly string[], declaredOmitted = 0): { paths: string[]; omitted: number } {
  return {
    paths: paths.slice(0, TURN_SETTLEMENT_PUBLIC_PATH_SAMPLE_LIMIT),
    omitted: declaredOmitted + Math.max(0, paths.length - TURN_SETTLEMENT_PUBLIC_PATH_SAMPLE_LIMIT),
  };
}

/**
 * Suffix describing a bounded path sample. When `declaredCount` is given and
 * exceeds the known paths (sample + omitted), the wording downgrades to
 * "known paths" so the sentence never claims completeness it doesn't have.
 */
function pathFacts(sample: { paths: string[]; omitted: number }, declaredCount?: number): string {
  const known = sample.paths.length + sample.omitted;
  const complete = declaredCount === undefined || known === declaredCount;
  if (sample.paths.length === 0) {
    if (sample.omitted === 0) return "; exact paths were not captured";
    return complete ? "; paths were not shown" : "; known paths were not shown";
  }
  if (complete) {
    return `: ${sample.paths.join(", ")}${sample.omitted > 0 ? `; ${sample.omitted} more not shown` : ""}`;
  }
  return `; known paths: ${sample.paths.join(", ")}${sample.omitted > 0 ? `; ${sample.omitted} more known paths not shown` : ""}`;
}

export function describeSettlementNotice(notice: TurnSettlementNotice): SettlementNoticeCopy {
  // Current workers suppress archived notices whose durable receipt proves a
  // complete no-loss save. Keep rolling-version clients truthful too: an older
  // worker may still project that shape, and archive must not turn proof of a
  // completed save into an unfinished-saving or possible-loss claim.
  const { title, body } =
    notice.state === "archived" && notice.receipt?.loss.certainty === "none"
      ? {
          title: "This turn's changes were saved before the chat ended",
          body: "The reply above and this turn's project changes were saved. The chat then ended.",
        }
      : STATE_COPY[notice.state];
  const details: string[] = [];
  const receipt = notice.receipt;
  if (receipt) {
    const published = receipt.published.slice(0, TURN_SETTLEMENT_PUBLIC_PATH_SAMPLE_LIMIT);
    for (const publication of published) {
      details.push(`Published ${publication.path}: ${publication.url}`);
    }
    const publishedOmitted =
      (receipt.publishedOmittedCount ?? 0) +
      Math.max(0, receipt.published.length - TURN_SETTLEMENT_PUBLIC_PATH_SAMPLE_LIMIT);
    if (publishedOmitted > 0) {
      details.push(
        `Published ${receipt.publishedCount ?? published.length + publishedOmitted} paths in total; ${publishedOmitted} more not shown.`,
      );
    }
    const publicationFailures = receipt.publicationFailures.slice(0, TURN_SETTLEMENT_PUBLIC_PATH_SAMPLE_LIMIT);
    for (const failure of publicationFailures) {
      details.push(`Could not publish ${failure.path}.`);
    }
    const publicationFailuresOmitted =
      (receipt.publicationFailuresOmittedCount ?? 0) +
      Math.max(0, receipt.publicationFailures.length - TURN_SETTLEMENT_PUBLIC_PATH_SAMPLE_LIMIT);
    if (publicationFailuresOmitted > 0) {
      details.push(
        `Could not publish ${receipt.publicationFailuresCount ?? publicationFailures.length + publicationFailuresOmitted} paths in total; ${publicationFailuresOmitted} more not shown.`,
      );
    }
    if (receipt.synced.count > 0) {
      const sample = boundedPathSample(receipt.synced.paths, receipt.synced.pathsOmittedCount ?? 0);
      const facts = pathFacts(sample);
      details.push(`Saved ${receipt.synced.count} project ${receipt.synced.count === 1 ? "path" : "paths"}${facts}.`);
    }
    for (const skipped of receipt.skipped.slice(0, TURN_SETTLEMENT_PUBLIC_SKIP_GROUP_LIMIT)) {
      const source = skipped.source === "pull" ? "workspace pull" : "project-file save";
      const reason = SKIP_REASON_COPY[skipped.reason];
      const sample = boundedPathSample(skipped.paths, skipped.pathsOmittedCount ?? 0);
      const facts = pathFacts(sample, skipped.count);
      const countCopy =
        skipped.countCertainty === "lower_bound"
          ? `At least ${skipped.count} ${skipped.count === 1 ? "path was" : "paths were"} skipped`
          : `Skipped ${skipped.count} ${skipped.count === 1 ? "path" : "paths"}`;
      details.push(`${countCopy} during ${source} (${reason})${facts}.`);
    }
    if (receipt.loss.certainty === "known") {
      const sample = boundedPathSample(receipt.loss.knownPaths, receipt.loss.knownPathsOmittedCount ?? 0);
      const facts = pathFacts(sample);
      details.push(`Known unsaved paths (${receipt.loss.knownCount})${facts}.`);
    } else if (receipt.loss.certainty === "unknown") {
      details.push("Awesomic could not determine exactly which project changes were not saved.");
    }
  }
  if (notice.primary) {
    details.push(`Stopped while ${PHASE_COPY[notice.primary.phase]}: ${REASON_COPY[notice.primary.reason]}.`);
  }
  if (notice.secondary) {
    details.push(SECONDARY_COPY[notice.secondary.action](notice.secondary.count));
  }
  return { title, body, details, supportId: notice.supportId, tone: "informational" };
}
