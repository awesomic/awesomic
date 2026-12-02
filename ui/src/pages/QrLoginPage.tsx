import { type ReactNode, useEffect, useMemo, useState } from "react";
import { useLocation, useNavigate } from "react-router-dom";
import {
  claimQrOffer,
  inspectQrOffer,
  isQrCodeGone,
  type QrOfferInspect,
  type QrRequesterTicket,
} from "@/api/qr-login";
import { AUTH_PRIMARY_BUTTON_CLASS } from "@/components/auth/AuthForms";
import { AuthScene } from "@/components/auth/AuthScene";
import { QrScannedWithCamera } from "@/components/qr-login/QrScannedWithCamera";
import { QrCountdown, QrMatchNumber } from "@/components/qr-login/qr-login-parts";
import { Button, Skeleton } from "@/components/ui";
import { useQrRequesterSignIn } from "@/hooks/use-qr-login";
import type { QrClaimRouteState } from "@/hooks/use-qr-scan";
import { accountLabel, displayEmail, personLabel } from "@/lib/display-email";
import { LOGIN_PATH, STUDIO_HOME_PATH } from "@/lib/new-task-draft";
import { environmentName, localQrDeadline, parseQrFragment, type QrLoginKind } from "@/lib/qr-login-code";
import { clearQrFragment, peekQrFragment } from "@/lib/qr-login-fragment";
import { navigateAfterAuth } from "@/lib/resume-clone-intent";
import { useAuthStore } from "@/stores/auth-store";

const PRIMARY = `${AUTH_PRIMARY_BUTTON_CLASS} w-full`;

/** The payload: from the in-app scanner (router state) or a link's fragment, stashed at boot. */
function readPayload(state: unknown): { kind: QrLoginKind; code: string } | null {
  const routed = state as Partial<QrClaimRouteState> | null;
  if (routed?.kind === "offer" && typeof routed.code === "string") return parseQrFragment(`#o.${routed.code}`);
  return peekQrFragment();
}

/** `/qr`: a device signing in by an offer a signed-in device showed. */
export function QrLoginPage() {
  const location = useLocation();
  const navigate = useNavigate();
  const [payload] = useState(() => readPayload(location.state));

  // The code now lives in this page's state only: drop it from the stash and history.
  // biome-ignore lint/correctness/useExhaustiveDependencies: once, on arrival
  useEffect(() => {
    clearQrFragment();
    if (location.state) navigate(location.pathname, { replace: true, state: null });
  }, []);

  if (!payload) {
    return (
      <Notice heading="Nothing to sign in with" description="Show the QR code again on your signed-in device.">
        <HomeButton />
      </Notice>
    );
  }
  if (payload.kind === "request") return <QrScannedWithCamera />;
  return <QrOfferClaim code={payload.code} />;
}

function Notice({ heading, description, children }: { heading: string; description: string; children?: ReactNode }) {
  return (
    <AuthScene heading={heading} description={description}>
      {children ? <div className="flex flex-col gap-2">{children}</div> : null}
    </AuthScene>
  );
}

function HomeButton() {
  const navigate = useNavigate();
  const signedIn = useAuthStore((state) => state.user !== null);
  return (
    <Button
      type="button"
      variant="outline"
      className={PRIMARY}
      onClick={() => navigate(signedIn ? STUDIO_HOME_PATH : LOGIN_PATH, { replace: true })}
    >
      {signedIn ? "Back to Awesomic" : "Go to sign in"}
    </Button>
  );
}

function QrOfferClaim({ code }: { code: string }) {
  const navigate = useNavigate();
  const user = useAuthStore((state) => state.user);
  const [account, setAccount] = useState<QrOfferInspect | null>(null);
  const [problem, setProblem] = useState<"expired" | "error" | null>(null);
  const [attempt, setAttempt] = useState(0);
  const [claiming, setClaiming] = useState(false);
  const [ticket, setTicket] = useState<QrRequesterTicket | null>(null);
  // The offer flow already named the account before Continue, so it signs in directly.
  const { status } = useQrRequesterSignIn(ticket);
  const deadline = useMemo(() => (ticket ? localQrDeadline(ticket.expiresAt, Date.now()) : 0), [ticket]);
  const environment = environmentName(window.location.origin);

  useEffect(() => {
    void attempt;
    let active = true;
    setProblem(null);
    inspectQrOffer(code)
      .then((next) => {
        if (active) setAccount(next);
      })
      .catch((error: unknown) => {
        if (active) setProblem(isQrCodeGone(error) ? "expired" : "error");
      });
    return () => {
      active = false;
    };
  }, [attempt, code]);

  useEffect(() => {
    if (status === "signed-in") void navigateAfterAuth(navigate, STUDIO_HOME_PATH);
  }, [navigate, status]);

  async function claim() {
    if (claiming) return;
    setClaiming(true);
    try {
      setTicket(await claimQrOffer(code));
    } catch (error) {
      setProblem(isQrCodeGone(error) ? "expired" : "error");
    } finally {
      setClaiming(false);
    }
  }

  if (problem === "expired" || status === "expired") {
    return (
      <Notice
        heading="This code expired"
        description="Codes work once and only for 2 minutes. Show a new QR code on your signed-in device and scan it again."
      >
        <HomeButton />
      </Notice>
    );
  }
  if (status === "denied") {
    return (
      <Notice heading="Sign-in was declined" description="Nothing changed here. Start again on your other device.">
        <HomeButton />
      </Notice>
    );
  }
  if (status === "approver-signed-out") {
    return (
      <Notice
        heading="Your other device signed out"
        description="It signed out before this device finished. Start again from a signed-in device."
      >
        <HomeButton />
      </Notice>
    );
  }
  if (status === "refused") {
    return (
      <Notice
        heading="This account can't sign in here"
        description="The sign-in was approved, but the account can't sign in right now. Sign in with email and password to see why."
      >
        <HomeButton />
      </Notice>
    );
  }
  if (problem === "error" || status === "error") {
    return (
      <Notice heading="Something went wrong" description="Couldn't finish signing in. Check your connection.">
        {ticket ? (
          <HomeButton />
        ) : (
          <Button type="button" className={PRIMARY} onClick={() => setAttempt((value) => value + 1)}>
            Try again
          </Button>
        )}
      </Notice>
    );
  }
  if (status === "signing-in" || status === "signed-in") {
    return <Notice heading="Signing you in…" description={`Opening ${environment}.`} />;
  }
  if (ticket) {
    return (
      <AuthScene heading="Almost there" description="Type this number on your other device.">
        <div className="flex flex-col items-center gap-4">
          <QrMatchNumber number={ticket.number} label="Your number" />
          <QrCountdown deadline={deadline} />
        </div>
      </AuthScene>
    );
  }
  if (!account) {
    return (
      <AuthScene heading="Sign in with QR code" description="Checking the code…">
        <div className="flex flex-col gap-3" aria-busy="true">
          <Skeleton className="h-5 w-3/4 self-center" />
          <Skeleton className="h-11 w-full rounded-xl" />
        </div>
      </AuthScene>
    );
  }

  const sameAccount = user?.email.toLowerCase() === account.email.toLowerCase();
  return (
    <AuthScene
      heading={`Sign in as ${personLabel(account)}`}
      description={`${displayEmail(account.email) ?? personLabel(account)} on ${environment}`}
    >
      <div className="flex flex-col gap-3">
        {user && !sameAccount ? (
          <p className="rounded-xl bg-muted/70 px-3 py-2.5 text-center text-sm text-muted-foreground">
            You're signed in as <span className="font-medium text-foreground">{accountLabel(user)}</span> here.
            Continuing switches this device to {displayEmail(account.email) ?? personLabel(account)}.
          </p>
        ) : null}
        {sameAccount ? (
          <>
            <p className="text-center text-sm text-muted-foreground">You're already signed in as this account.</p>
            <HomeButton />
          </>
        ) : (
          <Button type="button" size="lg" className={PRIMARY} disabled={claiming} onClick={() => void claim()}>
            {claiming ? "Continuing…" : "Continue"}
          </Button>
        )}
      </div>
    </AuthScene>
  );
}
