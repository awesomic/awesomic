import { useCallback, useState } from "react";
import { useSearchParams } from "react-router-dom";
import { updateWelcomeApi } from "@/api/onboarding";
import { dispatchNewTaskPromptFocus } from "@/lib/new-task-prompt-events";
import {
  isWelcomeReplay,
  needsWelcome,
  type OnboardingFlagStatus,
  type OnboardingState,
  parseOnboardingState,
  withoutWelcomeReplay,
  withWelcome,
} from "@/lib/onboarding/onboarding-state";
import { useAuthStore } from "@/stores/auth-store";
import { registerAuthenticatedStateReset } from "@/stores/authenticated-state-registry";

export type WelcomeOutcome = "skip" | "explore" | "write" | "memory";

interface WelcomeActions {
  onExplore: () => void;
  onImportMemory: () => void;
}

// The account whose welcome was answered in this tab. Keeps it from reopening on
// later navigation while the save is in flight or after a failed save rolls back.
let answeredUserId: string | null = null;
// Sign-out or a principal change forgets it, so the next sign-in trusts the server flag again.
registerAuthenticatedStateReset("welcome-answered-in-tab", () => {
  answeredUserId = null;
});

/**
 * True while the signed-in account still owes the welcome and hasn't answered it in this tab.
 * Never while impersonating: the server keeps support from answering for the client, so the
 * stories would reopen on every load of the session. "Replay welcome" still opens them.
 */
export function useWelcomePending(): boolean {
  return useAuthStore(
    (state) => !state.isImpersonating && needsWelcome(state.user?.onboarding) && state.user?.id !== answeredUserId,
  );
}

// Writes only while `userId` is still the signed-in account: a save that settles
// after a sign-out and another sign-in must not land on the next user.
function writeOnboarding(userId: string, next: OnboardingState): OnboardingState | undefined {
  const { user, setUser } = useAuthStore.getState();
  if (user?.id !== userId) return undefined;
  const previous = user.onboarding;
  setUser({ ...user, onboarding: next });
  return previous;
}

async function persistWelcome(status: OnboardingFlagStatus): Promise<void> {
  const user = useAuthStore.getState().user;
  if (!user) return;
  const previous = writeOnboarding(user.id, withWelcome(user.onboarding ?? {}, status, new Date().toISOString()));
  try {
    const confirmed = parseOnboardingState((await updateWelcomeApi(status)).onboarding);
    if (confirmed) writeOnboarding(user.id, confirmed);
  } catch (error) {
    console.warn("[onboarding] Welcome save failed; restoring the previous flags", error);
    if (previous) writeOnboarding(user.id, previous);
  }
}

/**
 * Answers the welcome from another onboarding (a workshop link), so the stories
 * do not open on top of the prompt that onboarding just filled in.
 */
export function completeWelcomeElsewhere(): void {
  const user = useAuthStore.getState().user;
  if (!user || useAuthStore.getState().isImpersonating || !needsWelcome(user.onboarding)) return;
  answeredUserId = user.id;
  void persistWelcome("done");
}

export function useNewTaskWelcome({ onExplore, onImportMemory }: WelcomeActions): {
  open: boolean;
  outcome: WelcomeOutcome | null;
  finish: (outcome: WelcomeOutcome) => void;
} {
  const pending = useWelcomePending();
  const [searchParams, setSearchParams] = useSearchParams();
  // "Replay welcome" in the account menu reopens the stories for an account that already answered them.
  const replaying = isWelcomeReplay(searchParams);
  const [outcome, setOutcome] = useState<WelcomeOutcome | null>(null);

  const finish = useCallback(
    (next: WelcomeOutcome) => {
      answeredUserId = useAuthStore.getState().user?.id ?? null;
      setOutcome(next);
      if (replaying) setSearchParams((current) => withoutWelcomeReplay(current), { replace: true });
      void persistWelcome(next === "skip" ? "skipped" : "done");
      if (next === "explore") window.setTimeout(onExplore, 0);
      if (next === "write") window.setTimeout(dispatchNewTaskPromptFocus, 0);
      if (next === "memory") window.setTimeout(onImportMemory, 0);
    },
    [onExplore, onImportMemory, replaying, setSearchParams],
  );

  return { open: replaying || (pending && outcome === null), outcome, finish };
}
