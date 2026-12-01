import type { NavigateFunction } from "react-router-dom";
import { consumeCloneIntent } from "@/lib/trends-clone-intent";
import { isConnectReturnTo, isSiteAccessHandshakeReturnTo } from "./connect-return-to";
import { takeHeldQrApproval } from "./qr-held-approval";
import { QR_APPROVE_PATH } from "./qr-login-code";
import { consumeShareReturn } from "./share-return-intent";
import {
  buildExploreResumePath,
  consumePendingStartPrompt,
  makesRoomForSignedOutStart,
  peekPendingStartNonce,
  promptCarriedBy,
  withPendingStartLanding,
} from "./signed-out-start";

/**
 * Post-auth navigation. A connect consent in flight wins first. Next, a sign-in QR
 * scanned while signed out opens its approve screen: it expires in two minutes and the
 * person scanned it just now. If an anon user stashed a return path (e.g. a shared
 * preview they lacked access to) before signing in, land back there first. Else
 * if they stashed a Trends "Copy design" intent (Remix), open Explore with that
 * project queued in the composer — the same state a signed-in Remix leaves. A prompt
 * sent with "Start creating" whose sign-up URL did not survive (the email-verification
 * link opens a fresh page) stays in its stash and the landing page puts it in the
 * composer. Otherwise fall back to the caller's normal destination.
 *
 * Each auth surface has exactly one trigger (LoginPage's `user`-set effect,
 * VerifyEmailPage's post-verify call) so this never double-fires for one auth.
 * Both stashes are one-shot, and the share-return branch discards any clone
 * intent it wins over, so a stale intent cannot hijack a later unrelated login.
 */
export async function navigateAfterAuth(
  navigate: NavigateFunction,
  fallbackDestination: string,
  signedInEmail?: string | null,
): Promise<void> {
  if (isConnectReturnTo(fallbackDestination)) {
    consumeShareReturn();
    consumeCloneIntent();
    consumePendingStartPrompt();
    takeHeldQrApproval();
    if (isSiteAccessHandshakeReturnTo(fallbackDestination) && typeof window !== "undefined") {
      window.location.assign(fallbackDestination);
    } else {
      navigate(fallbackDestination, { replace: true });
    }
    return;
  }
  const heldApproval = takeHeldQrApproval();
  if (heldApproval) {
    // Like every winning branch, drop the stashes it beats so they cannot hijack a later sign-in.
    consumeShareReturn();
    consumeCloneIntent();
    consumePendingStartPrompt();
    navigate(QR_APPROVE_PATH, { replace: true, state: { code: heldApproval } });
    return;
  }
  const shareReturn = consumeShareReturn();
  if (shareReturn) {
    // Share-return wins, so drop any clone intent stashed in the same session.
    // Left in place it would survive its TTL and hijack the next auth event —
    // register, verify email, and VerifyEmailPage calls this again.
    consumeCloneIntent();
    consumePendingStartPrompt();
    navigate(shareReturn, { replace: true });
    return;
  }

  const itemId = consumeCloneIntent();
  // Only the studio root and Explore make room for what the visitor started signed out; a page they were
  // sent here from (a guarded route, a consent screen) is where they asked to go, and drops the stashes.
  if (!makesRoomForSignedOutStart(fallbackDestination)) {
    consumePendingStartPrompt();
    navigate(fallbackDestination, { replace: true });
    return;
  }
  const pendingNonce = peekPendingStartNonce(signedInEmail);
  if (itemId) {
    // A typed prompt travels in the address when it is there; one that is not waits in the stash, and the
    // marker tells the landing page to take it.
    navigate(
      buildExploreResumePath({
        copy: itemId,
        prompt: promptCarriedBy(fallbackDestination),
        resume: pendingNonce,
      }),
      { replace: true },
    );
    return;
  }
  navigate(withPendingStartLanding(fallbackDestination, pendingNonce), { replace: true });
}
