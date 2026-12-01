import { ShieldCheck } from "lucide-react";
import { type FormEvent, useEffect, useState } from "react";
import { Link } from "react-router-dom";
import { resendVerifyAccessApi, verifyAccessStatusApi } from "@/api/auth";
import { AuthScene } from "@/components/auth/AuthScene";
import { GoogleMark } from "@/components/icons";
import { Button, Field, FieldLabel, Input } from "@/components/ui";
import { useInternalAdmissionMode } from "@/lib/internal-admission";
import { HOME_PATH } from "@/lib/new-task-draft";
import { isNativeShell } from "@/lib/runtime-platform";
import { buildSocialStartUrl } from "@/lib/social-login-start";
import {
  maskEmail,
  readVerifyAccessEmail,
  rememberVerifyAccessEmail,
  type VerifyAccessLinkState,
  verifyAccessLinkState,
} from "@/lib/verify-access";

/** The server lets one link out a minute; the button waits as long, so a click never looks ignored. */
const RESEND_COOLDOWN_MS = 60_000;

/** What the server says about the link for `email`; `unknown` when it cannot be read. */
async function readLinkState(email: string): Promise<VerifyAccessLinkState> {
  try {
    return verifyAccessLinkState(await verifyAccessStatusApi(email));
  } catch {
    return "unknown";
  }
}

/**
 * "Verify your access" — where a claimed account lands instead of a failed sign-in.
 *
 * A Marketplace sync connected this account to its company and, because its email had never been
 * proved, signed it out everywhere and emailed a set-password link. The page says so in plain words,
 * lets the owner ask for a fresh link, and offers Google when Google sign-in is offered at all (never
 * in the iOS app, App Review guideline 4.8, the same rule as sign-in). Nothing here can be bought.
 *
 * It only says a link was sent when the server says one is out: when the claim's email failed, the
 * owner reads that no link arrived and sends one, and a resend that fails says so too.
 */
export function VerifyAccessPage() {
  const admissionMode = useInternalAdmissionMode();
  const [email, setEmail] = useState(() => readVerifyAccessEmail() ?? "");
  const [knownEmail] = useState(() => readVerifyAccessEmail());
  const [linkState, setLinkState] = useState<VerifyAccessLinkState>("unknown");
  const [sending, setSending] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [coolingDown, setCoolingDown] = useState(false);

  useEffect(() => {
    if (!knownEmail) return;
    let cancelled = false;
    void readLinkState(knownEmail).then((state) => {
      if (!cancelled) setLinkState(state);
    });
    return () => {
      cancelled = true;
    };
  }, [knownEmail]);

  useEffect(() => {
    if (!coolingDown) return;
    const timer = window.setTimeout(() => setCoolingDown(false), RESEND_COOLDOWN_MS);
    return () => window.clearTimeout(timer);
  }, [coolingDown]);

  async function resend(event: FormEvent) {
    event.preventDefault();
    const address = email.trim();
    if (!address) {
      setError("Enter the email you sign in with.");
      return;
    }
    setSending(true);
    setError(null);
    setNotice(null);
    try {
      const res = await resendVerifyAccessApi(address);
      rememberVerifyAccessEmail(address);
      // The resend answers the same words whatever happened; the status says whether a link left.
      const state = await readLinkState(address);
      setLinkState(state);
      if (state === "not_sent") setError("We couldn't send the link. Try again in a minute.");
      else setNotice(res.message);
      setCoolingDown(true);
    } catch (err) {
      setError(err instanceof Error ? err.message : "The link could not be sent. Try again in a minute.");
    } finally {
      setSending(false);
    }
  }

  const showGoogle = admissionMode === "public" && !isNativeShell();
  const masked = knownEmail ? <span className="font-medium text-foreground">{maskEmail(knownEmail)}</span> : null;
  const buttonLabel = sending
    ? "Sending…"
    : coolingDown
      ? linkState === "sent"
        ? "Link sent"
        : "Try again in a minute"
      : linkState === "sent"
        ? "Resend link"
        : "Send link";

  return (
    <AuthScene
      heading="Verify your access"
      description="For your security, we need to confirm it's you before you continue."
    >
      <form onSubmit={resend} className="flex flex-col gap-4" data-testid="verify-access">
        <div className="flex flex-col items-center gap-3 text-center">
          <span className="flex size-10 items-center justify-center rounded-full bg-muted text-foreground">
            <ShieldCheck className="size-5" aria-hidden="true" />
          </span>
          <p className="text-sm leading-6 text-muted-foreground" data-testid="verify-access-link-state">
            {!masked ? (
              "Enter the email you sign in with, and we'll send you a link to set a new password."
            ) : linkState === "sent" ? (
              <>We sent a link to {masked} to set a new password.</>
            ) : linkState === "not_sent" ? (
              <>We couldn't email a link to {masked} yet. Send one now to set a new password.</>
            ) : (
              <>To continue, set a new password from the link we email to {masked}.</>
            )}
          </p>
        </div>

        {knownEmail ? null : (
          <Field>
            <FieldLabel htmlFor="verify-access-email">Email</FieldLabel>
            <Input
              id="verify-access-email"
              type="email"
              autoComplete="email"
              value={email}
              onChange={(event) => setEmail(event.target.value)}
            />
          </Field>
        )}

        {notice ? (
          <p role="status" className="text-center text-sm text-muted-foreground">
            {notice}
          </p>
        ) : null}
        {error ? (
          <p role="alert" className="text-center text-sm text-destructive">
            {error}
          </p>
        ) : null}

        <Button type="submit" size="lg" disabled={sending || coolingDown}>
          {buttonLabel}
        </Button>
        {showGoogle ? (
          <Button asChild variant="outline" size="lg">
            <a href={buildSocialStartUrl("google", HOME_PATH)} data-testid="verify-access-google">
              <GoogleMark className="size-4" />
              Use Google instead
            </a>
          </Button>
        ) : null}
        <Button asChild variant="ghost" size="sm">
          <Link to="/login">Back to sign in</Link>
        </Button>
      </form>
    </AuthScene>
  );
}
