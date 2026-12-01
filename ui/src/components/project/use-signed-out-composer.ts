import { useCallback } from "react";
import { useNavigate } from "react-router-dom";
import { useExploreTalentReturnTo } from "@/components/new-task/use-explore-talent-return-to";
import { START_CREATING_LABEL, startCreating } from "@/lib/signed-out-start";
import { useAuthStore } from "@/stores/auth-store";

/**
 * A visitor who is not signed in can write a prompt but not send it. Their composer offers no project,
 * files or voice (those need an account), and its send button becomes "Start creating" once there is text:
 * pressing it keeps the prompt and opens sign-up, which brings them back to Explore with it.
 *
 * `signedOut` is known only once the session check settles, so nothing flips while it is running.
 */
export function useSignedOutComposer(prompt: string) {
  const signedOut = useAuthStore((state) => state.user === null && !state.isLoading);
  const navigate = useNavigate();
  const returnTo = useExploreTalentReturnTo();
  const canStart = signedOut && prompt.trim().length > 0;
  const start = useCallback(() => {
    if (canStart) startCreating(navigate, prompt, undefined, { returnTo });
  }, [canStart, navigate, prompt, returnTo]);
  return { signedOut, canStart, start, startLabel: canStart ? START_CREATING_LABEL : null };
}
