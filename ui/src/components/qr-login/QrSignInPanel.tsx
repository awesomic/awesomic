import { useEffect, useMemo } from "react";
import { createQrRequest } from "@/api/qr-login";
import { Button } from "@/components/ui";
import { useQrRequesterSignIn, useRenewingQrCode } from "@/hooks/use-qr-login";
import { displayEmail, personLabel } from "@/lib/display-email";
import { buildQrLoginUrl, localQrDeadline } from "@/lib/qr-login-code";
import { GetTheAppLinks, QrCodeBox, QrCountdown, QrMatchNumber } from "./qr-login-parts";

/**
 * Web sign-in by phone: a QR code for the Awesomic app on a signed-in phone, and
 * the number to type there. Polls while visible, renews an expired code for up to
 * 10 minutes, and signs in through the same path as a password — the login page's
 * own post-auth redirect takes it from there.
 */
export function QrSignInPanel() {
  const { code: request, failure, exhausted, onExpired, restart } = useRenewingQrCode(createQrRequest);
  const { status, account, confirm, reject } = useQrRequesterSignIn(request, { confirmAccount: true });
  const deadline = useMemo(() => (request ? localQrDeadline(request.expiresAt, Date.now()) : 0), [request]);

  useEffect(() => {
    if (status === "expired") onExpired();
  }, [status, onExpired]);

  const stopped =
    failure === "rate-limited"
      ? "Too many codes — try again in a few minutes."
      : failure === "error"
        ? "Couldn't start sign-in by QR code. Try again."
        : status === "error"
          ? "Your phone approved, but this browser couldn't finish signing in. Try a new code."
          : status === "confirm-expired"
            ? "That took too long, so nothing was signed in. Tap New code and scan it again."
            : status === "not-me"
              ? "Not signed in. Scan with your own phone to sign in."
              : status === "denied"
                ? "Sign-in was declined on your phone."
                : status === "approver-signed-out"
                  ? "Your phone signed out before this finished. Start again."
                  : status === "refused"
                    ? "This account can't sign in here right now. Sign in with email and password to see why."
                    : exhausted
                      ? "This code expired."
                      : null;

  if (stopped) {
    return (
      <div className="flex flex-col items-center gap-3 py-2 text-center" role="status">
        <p className="text-sm text-muted-foreground">{stopped}</p>
        <Button type="button" variant="outline" className="!h-11 !rounded-xl" onClick={restart}>
          New code
        </Button>
      </div>
    );
  }

  if (status === "confirm" && account) {
    return (
      <div className="flex flex-col items-center gap-3 py-2 text-center" role="status">
        <p className="text-sm text-muted-foreground">Your phone approved. Sign in as</p>
        <p className="text-base font-medium text-foreground">{personLabel(account)}</p>
        {account.name && displayEmail(account.email) ? (
          <p className="-mt-2 text-sm text-muted-foreground">{displayEmail(account.email)}</p>
        ) : null}
        <Button type="button" className="!h-11 w-full !rounded-xl" onClick={confirm}>
          Continue
        </Button>
        <Button type="button" variant="ghost" className="!h-11 w-full !rounded-xl" onClick={reject}>
          Not me
        </Button>
      </div>
    );
  }

  if (status === "signing-in" || status === "signed-in") {
    return (
      <p className="py-6 text-center text-sm text-muted-foreground" role="status">
        Signing you in…
      </p>
    );
  }

  return (
    <div className="flex flex-col items-center gap-4" aria-busy={!request}>
      <QrCodeBox
        value={request ? buildQrLoginUrl(window.location.origin, "request", request.code) : null}
        label="QR code to sign in with your phone"
      />
      {request ? (
        <>
          <QrMatchNumber number={request.number} label="Then type this number on your phone" />
          <QrCountdown deadline={deadline} />
        </>
      ) : null}
      <GetTheAppLinks />
    </div>
  );
}
