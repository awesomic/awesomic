import { useEffect, useRef } from "react";
import { useSearchParams } from "react-router-dom";
import { fillAndFocusNewTaskPrompt } from "@/lib/new-task-prompt-events";
import { readStartResume, takePendingStartPrompt } from "@/lib/signed-out-start";

/**
 * A prompt written signed out that the address did not carry (a long one, an email confirmation, a social
 * sign-in) waited in its stash. Only an arrival the sign-up marked (`?resume=<nonce>`, the nonce of that very
 * stash) takes it, once the visitor is signed in. It reads the address and never writes it, so it cannot race
 * the composer, which owns removing `?prompt=`; the marker stays in the address, inert once the stash is spent.
 *
 * The marker can outlive its arrival (history, a copied link, a tab left open), so the stash is taken at most
 * once per mount and only by a page that arrived signed in or was still waiting for the session check. A page
 * whose session check settled signed out was not the arrival the sign-up marked: a sign-in that reaches it
 * from another tab leaves the stash to the tab that made it.
 */
export function useStartResume(signedIn: boolean, sessionLoading: boolean, signedInEmail?: string | null): void {
  const [searchParams] = useSearchParams();
  const nonce = readStartResume(searchParams);
  const armed = useRef(signedIn || sessionLoading);
  useEffect(() => {
    if (!sessionLoading && !signedIn) {
      armed.current = false;
      return;
    }
    if (!nonce || !signedIn || !armed.current) return;
    armed.current = false;
    const waiting = takePendingStartPrompt(nonce, signedInEmail);
    if (waiting) fillAndFocusNewTaskPrompt(waiting);
  }, [nonce, signedIn, sessionLoading, signedInEmail]);
}
