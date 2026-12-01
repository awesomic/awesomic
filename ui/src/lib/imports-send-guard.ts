/**
 * Pre-Send + post-commit decision logic for the imports composer guard
 * (Fix-A.4). Pure helper so the policy is unit-tested in isolation and
 * stays consistent across `PromptBar.tsx` (canvas + project chat) and
 * `NewChatTypeCards.tsx` (recents).
 *
 * Why a helper:
 *   - PromptBar's handleSubmit is 200+ LOC; inline logic here would drift
 *     between callers (we already had two parallel toast strings before).
 *   - Toast wording is user-visible — pin it in one place.
 *   - The decision is data-in / data-out — the consumer just dispatches
 *     `decision.action` to its toast surface.
 *
 * AGENTS.md § Large-file rule — registered in helpers-registry.md.
 */

export type ToastType = "success" | "error" | "info";

export type SendGuardDecision =
  | { action: "send" }
  | { action: "block"; toast: { message: string; tone: ToastType } }
  | { action: "warn"; toast: { message: string; tone: ToastType } };

export interface BlockingChipSnapshot {
  pending: number;
}

export interface CommitResultSnapshot {
  committed: number;
  failed: number;
}

/**
 * Decide whether to allow Send, given the chip state at submit time.
 * Pending real chips (uploads in flight, web grab capturing) should block:
 * starting a run right now will likely miss them, and the orchestrator's
 * 30 s wait window only rescues some.
 */
export function decidePreSendImportGuard(blocking: BlockingChipSnapshot): SendGuardDecision {
  if (blocking.pending > 0) {
    const noun = blocking.pending === 1 ? "import" : "imports";
    return {
      action: "block",
      toast: {
        message: `Waiting for ${blocking.pending} ${noun} to finish — try again in a few seconds`,
        tone: "info",
      },
    };
  }
  return { action: "send" };
}

/**
 * Decide whether to continue after `commitStagedImports` returns.
 *   - all-failed → block: the user attached imports for a reason; running
 *     anyway produces output anchored on nothing they sent.
 *   - some failed → warn: agent will see the IMPORTS UNAVAILABLE block on
 *     the server side, but the user should know why their generation may
 *     be partial.
 *   - none failed → send.
 */
export function decidePostCommitImportGuard(commit: CommitResultSnapshot): SendGuardDecision {
  if (commit.committed === 0 && commit.failed > 0) {
    const noun = commit.failed === 1 ? "import" : "imports";
    return {
      action: "block",
      toast: {
        message: `Couldn't save any of your ${commit.failed} attached ${noun}. Run not started — please re-attach.`,
        tone: "error",
      },
    };
  }
  if (commit.failed > 0) {
    const noun = commit.failed === 1 ? "import" : "imports";
    return {
      action: "warn",
      toast: {
        message: `${commit.failed} ${noun} failed and will be skipped`,
        tone: "info",
      },
    };
  }
  return { action: "send" };
}
