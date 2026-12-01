import { useCallback, useEffect, useState } from "react";
import { useLocation, useNavigate, useSearchParams } from "react-router-dom";
import { confirmPasswordResetApi, requestPasswordResetApi, verifyAccessStatusApi } from "@/api/auth";
import {
  AUTH_ERROR_CLASS,
  ForgotForm,
  LoginForm,
  type RegisterDraft,
  RegisterForm,
  ResetForm,
} from "@/components/auth/AuthForms";
import { AuthScene } from "@/components/auth/AuthScene";
import { CheckEmailDescription, CheckEmailIcon, CheckEmailNotice } from "@/components/auth/check-email-notice";
import { MovedFromMarketplaceNotice } from "@/components/auth/ee-sign-in-links";
import { SocialLoginButtons } from "@/components/auth/SocialLoginButtons";
import { TermsNotice } from "@/components/auth/terms-consent";
import { EnvironmentSwitcher } from "@/components/qr-login/EnvironmentSwitcher";
import { QrNativeScanOption, QrWebSignInMode, QrWebSignInOption } from "@/components/qr-login/QrLoginOptions";
import { Alert, AlertDescription, Button } from "@/components/ui";
import { useNativeSocialLogin } from "@/hooks/use-native-social-login";
import { useSessionFromOtherTab } from "@/hooks/use-session-from-other-tab";
import { readPrefilledEmail } from "@/lib/auth-prefill-email";
import { readAuthReturnTo, stashAuthReturnTo } from "@/lib/auth-return-to";
import { isConnectReturnTo, isSiteAccessHandshakeReturnTo, stashConnectReturnTo } from "@/lib/connect-return-to";
import { runHandledAuthAction } from "@/lib/handled-auth-action";
import { useInternalAdmissionMode } from "@/lib/internal-admission";
import { LOGIN_PATH, SIGNUP_PATH, STUDIO_HOME_PATH } from "@/lib/new-task-draft";
import { navigateAfterAuth } from "@/lib/resume-clone-intent";
import { isNativeShell } from "@/lib/runtime-platform";
import {
  bindPendingStartToEmail,
  makesRoomForSignedOutStart,
  peekPendingStartNonce,
  peekPendingStartPrompt,
  withPendingStartLanding,
  withRemixResume,
} from "@/lib/signed-out-start";
import { readSocialLoginNotice } from "@/lib/social-login-notice";
import { SOCIAL_PROVIDERS } from "@/lib/social-login-start";
import { STORAGE_KEYS } from "@/lib/storage-keys";
import { TEAMMATE_INVITE_LINK_PURPOSE } from "@/lib/teammate-invite";
import { peekCloneIntent } from "@/lib/trends-clone-intent";
import type { ForgotValues, LoginValues, RegisterValues, ResetValues } from "@/lib/validation/auth";
import {
  forgetVerifyAccessEmail,
  isAccessVerificationRequired,
  readVerifyAccessEmail,
  rememberVerifyAccessEmail,
  studioPasswordLinkSent,
  VERIFY_ACCESS_LINK_PURPOSE,
  VERIFY_ACCESS_PATH,
} from "@/lib/verify-access";
import { useAuthStore } from "@/stores/auth-store";
import { IMPERSONATION_ENDED_MESSAGE, isImpersonationEndedNotice } from "@/stores/impersonation-session";
import { postLoginDestinationForAccount, postLoginDestinationForDraft } from "./login-redirect";

type AuthMode = "login" | "register" | "forgot" | "reset";

/** The address for sign-in or sign-up, keeping the current query minus the legacy `mode=register`. */
function authPathFor(mode: "login" | "register", searchParams: URLSearchParams): string {
  const params = new URLSearchParams(searchParams);
  if (params.get("mode") === "register") params.delete("mode");
  const query = params.toString();
  const path = mode === "register" ? SIGNUP_PATH : LOGIN_PATH;
  return query ? `${path}?${query}` : path;
}

export function LoginPage() {
  const navigate = useNavigate();
  const location = useLocation();
  const [searchParams, setSearchParams] = useSearchParams();
  const prompt = searchParams.get("prompt");
  const requestedMode = searchParams.get("mode");
  const onSignupPath = location.pathname === SIGNUP_PATH;
  const resetToken = searchParams.get("reset_token");
  // The emailed link of a claimed account: the same form, framed as the security step it is.
  const verifyingAccess = Boolean(resetToken) && searchParams.get("purpose") === VERIFY_ACCESS_LINK_PURPOSE;
  // An invited teammate's emailed link: the same form, as their first password.
  const invitedTeammate = Boolean(resetToken) && searchParams.get("purpose") === TEAMMATE_INVITE_LINK_PURPOSE;
  const user = useAuthStore((s) => s.user);
  const login = useAuthStore((s) => s.login);
  const register = useAuthStore((s) => s.register);
  const storeError = useAuthStore((s) => s.error);
  const clearError = useAuthStore((s) => s.clearError);

  // `?mode=forgot` opens straight on the reset request, e.g. from "Email me a link to set one".
  const [qrMode, setQrMode] = useState(false);
  const [mode, setMode] = useState<AuthMode>(resetToken ? "reset" : requestedMode === "forgot" ? "forgot" : "login");
  const nativeShell = isNativeShell();
  const admissionMode = useInternalAdmissionMode();
  const [registerSuccess, setRegisterSuccess] = useState(false);
  const sessionFromOtherTab = useSessionFromOtherTab();
  // A Remix pressed while signed out waits for this sign-up; read once, the resume consumes it.
  const [pendingRemix] = useState(() => peekCloneIntent());
  // A prompt that did not fit in the address waits in its stash; the page says so all the same.
  const [pendingPrompt] = useState(() => peekPendingStartPrompt());
  const [pendingNonce] = useState(() => peekPendingStartNonce());
  // What the last sign-up sent, so "use a different email" brings the form back filled in.
  const [registerDraft, setRegisterDraft] = useState<RegisterDraft | null>(null);
  const [resetSuccess, setResetSuccess] = useState(false);
  const [resetMessage, setResetMessage] = useState<string | null>(null);
  const [resetUrl, setResetUrl] = useState<string | null>(null);
  // Set when a password sign-in emailed a migrated account its set-password link: the inbox screen can resend it.
  const [linkEmail, setLinkEmail] = useState<string | null>(null);
  const [linkResent, setLinkResent] = useState(false);
  const [formError, setFormError] = useState<string | null>(null);
  // Capture the broker outcome notice once, from the URL the page loaded with.
  // Holding it in state (rather than re-reading the live query) lets the effect
  // below strip the params so the banner shows once and never replays.
  const [socialNotice] = useState(() => readSocialLoginNotice(searchParams));

  // Keep the address in step with the form: /signup for "Create account", /login for "Sign in".
  const syncAddress = useCallback(
    (target: "login" | "register") => {
      if ((target === "register") !== onSignupPath) navigate(authPathFor(target, searchParams), { replace: true });
    },
    [onSignupPath, navigate, searchParams],
  );

  // Fail closed until the deployment-owned policy arrives: no signup or social
  // controls flash on an invite-only host during bootstrap or a failed request.
  // An invite-only host has no signup, so /signup lands on the sign-in address too.
  useEffect(() => {
    if (admissionMode !== "invite-only") return;
    setMode((current) => (current === "register" ? "login" : current));
    syncAddress("login");
  }, [admissionMode, syncAddress]);

  // Signup has its own address. A legacy `/login?mode=register` link moves to /signup,
  // and /signup itself opens the signup form once the admission policy arrives.
  useEffect(() => {
    if (admissionMode !== "public" || resetToken) return;
    if (onSignupPath) setMode("register");
    else if (requestedMode === "register") syncAddress("register");
  }, [admissionMode, onSignupPath, requestedMode, resetToken, syncAddress]);

  // Single post-auth navigation trigger. login()/register() set `user`
  // synchronously, so this effect owns the redirect (clone-intent resume or
  // fallback). The handlers must NOT also call navigateAfterAuth or the two
  // fire for one auth and the later one can overwrite the clone redirect.
  useEffect(() => {
    if (!user) return;
    const destination = postLoginDestinationForAccount(prompt, searchParams, user.id);
    // This tab did not make the sign-in: it waited on "Account created", or it was left on the sign-in page
    // ("use a different email", a reload) and adopted the session another tab wrote. The tab that opened
    // the confirmation link resumes the Remix or prompt, and taking the one-shot stashes here would leave it
    // with nothing. A page the visitor asked for (an invite, a `returnTo`) is not that resume: this tab lands
    // there too.
    if ((registerSuccess || sessionFromOtherTab.current) && makesRoomForSignedOutStart(destination)) {
      navigate(STUDIO_HOME_PATH, { replace: true });
      return;
    }
    void navigateAfterAuth(navigate, destination, user.email);
  }, [user, navigate, prompt, searchParams, registerSuccess, sessionFromOtherTab]);

  // A session that just ended (an old link, or the app reopened) may have ended because a Marketplace
  // sync claimed the account. Its owner is sent straight to "Verify your access" instead of a sign-in
  // form that cannot work for them. Any other ending signs in as usual.
  useEffect(() => {
    if (resetToken) return;
    const email = readVerifyAccessEmail();
    if (!email) return;
    let cancelled = false;
    verifyAccessStatusApi(email)
      .then(({ verifyAccess }) => {
        if (cancelled) return;
        if (verifyAccess) navigate(VERIFY_ACCESS_PATH, { replace: true });
        else forgetVerifyAccessEmail();
      })
      .catch(() => undefined);
    return () => {
      cancelled = true;
    };
  }, [navigate, resetToken]);

  // Persist a URL-carried prompt to localStorage so it survives the email-verify
  // hop (VerifyEmailPage reads only localStorage), regardless of how the user
  // reached /login?prompt= — e.g. a deep link redirected here by App.tsx, not
  // just the landing modal. Mirrors the landing page's own save.
  useEffect(() => {
    const p = prompt?.trim();
    if (!p) return;
    try {
      window.localStorage.setItem(STORAGE_KEYS.newTaskDraftText, p);
    } catch {
      // Storage may be unavailable in private/embedded contexts.
    }
  }, [prompt]);

  useEffect(() => {
    if (resetToken) {
      setMode("reset");
      setResetMessage(null);
      setResetUrl(null);
      setFormError(null);
    }
  }, [resetToken]);

  // Consume the one-shot broker outcome params: strip `<provider>`, `reason`
  // and `state` from the URL so the notice (captured above) shows once and can
  // neither replay on refresh nor linger into other auth panels. After the
  // strip the query no longer carries a notice, so the effect no-ops on rerun.
  useEffect(() => {
    const notice = readSocialLoginNotice(searchParams);
    if (!notice) return;
    const cleaned = new URLSearchParams(searchParams);
    cleaned.delete(notice.providerId);
    cleaned.delete("reason");
    cleaned.delete("state");
    setSearchParams(cleaned, { replace: true });
  }, [searchParams, setSearchParams]);

  function switchMode(newMode: AuthMode) {
    if (newMode === "register" && admissionMode !== "public") return;
    if (newMode === "register" || newMode === "login") syncAddress(newMode);
    setMode(newMode);
    clearError();
    setFormError(null);
    setRegisterSuccess(false);
    setResetSuccess(false);
    setResetMessage(null);
    setResetUrl(null);
    setLinkEmail(null);
    setLinkResent(false);
  }

  async function resendLink() {
    if (!linkEmail) return;
    setFormError(null);
    try {
      const res = await requestPasswordResetApi(linkEmail);
      if (res.resetUrl) setResetUrl(res.resetUrl);
      setLinkResent(true);
    } catch (err) {
      setFormError(err instanceof Error ? err.message : "Couldn't send the link");
    }
  }

  async function handleLogin(values: LoginValues) {
    clearError();
    setFormError(null);
    bindPendingStartToEmail(values.email);
    const result = await runHandledAuthAction(() => login(values.email, values.password));
    if (!result.ok && isAccessVerificationRequired(result.error)) {
      clearError();
      rememberVerifyAccessEmail(values.email);
      navigate(VERIFY_ACCESS_PATH);
      return;
    }
    // A client moved over from the Marketplace has no Studio password yet: the sign-in emailed them the link.
    const linkSent = result.ok ? null : studioPasswordLinkSent(result.error);
    if (linkSent) {
      clearError();
      // The reset request's inbox screen, without the sign-in page's social, QR and sign-up extras.
      setMode("forgot");
      setResetMessage(linkSent.message);
      setResetUrl(linkSent.resetUrl);
      setLinkEmail(values.email);
    }
  }

  async function handleRegister(values: RegisterValues) {
    if (admissionMode !== "public") return;
    clearError();
    setFormError(null);
    bindPendingStartToEmail(values.email);
    const result = await runHandledAuthAction(() =>
      register(values.name, values.email, values.password, {
        ...(values.phone ? { phone: values.phone } : {}),
      }),
    );
    if (!result.ok) return;

    const { autoLoggedIn } = result.value;
    if (!autoLoggedIn) {
      stashConnectReturnTo(searchParams.get("returnTo"));
      // The emailed verification link opens a new page load, which loses the
      // query: keep the page they were trying to reach.
      stashAuthReturnTo(readAuthReturnTo(searchParams));
      setRegisterDraft({ name: values.name, email: values.email, phone: values.phone });
      setRegisterSuccess(true);
    }
  }

  async function handleForgot(values: ForgotValues) {
    setFormError(null);
    try {
      const res = await requestPasswordResetApi(values.email);
      setResetMessage(res.message);
      setResetUrl(res.resetUrl ?? null);
    } catch (err) {
      setFormError(err instanceof Error ? err.message : "Password reset failed");
    }
  }

  async function handleReset(values: ResetValues) {
    setFormError(null);
    if (!resetToken) {
      setFormError("Reset token is missing.");
      return;
    }
    try {
      const res = await confirmPasswordResetApi(resetToken, values.password);
      if ("token" in res) {
        // Finishing "Verify your access" signs the owner in; the post-auth effect above navigates.
        forgetVerifyAccessEmail();
        useAuthStore.getState().adoptVerifiedSession(res.user, res.token);
        return;
      }
      setResetSuccess(true);
    } catch (err) {
      setFormError(err instanceof Error ? err.message : "Password reset failed");
    }
  }

  const savedPrompt = prompt?.trim() || pendingPrompt;
  const hasDraft = Boolean(savedPrompt);
  // QR sign-in waits for the admission policy like every other option on this page.
  const showQr = admissionMode !== null && mode === "login" && !registerSuccess;
  const qrOpen = qrMode && showQr && !isNativeShell();
  const registeredEmail = registerDraft?.email ?? "";
  const heading = qrOpen
    ? "Sign in with QR code"
    : mode === "login"
      ? isSiteAccessHandshakeReturnTo(searchParams.get("returnTo"))
        ? "Sign in to open this site"
        : isConnectReturnTo(searchParams.get("returnTo"))
          ? "Sign in to approve this app"
          : "Welcome back"
      : mode === "register"
        ? "Create your account"
        : mode === "forgot"
          ? "Reset your password"
          : verifyingAccess
            ? "Verify your access"
            : invitedTeammate
              ? "Set your password"
              : "Choose a new password";
  const description = qrOpen
    ? "Scan it with the Awesomic app on your signed-in phone: Account › Scan QR code."
    : mode === "login"
      ? "Sign in to continue to Awesomic."
      : mode === "register"
        ? "Start creating with Awesomic."
        : mode === "forgot"
          ? "We'll send a secure reset link to your email."
          : verifyingAccess
            ? "Set a new password to finish verifying your access."
            : invitedTeammate
              ? "Choose a password to sign in to Awesomic."
              : "Use at least 8 characters for your new password.";

  const errorMessage = formError ?? storeError;

  // Social sign-in returns the user to the same post-login destination the
  // email/password flow uses, and surfaces any broker error/policy redirect
  // (`/login?<provider>=…`) as a friendly notice.
  //
  // The social provider resolves the account, so this URL cannot know who will
  // sign in: it carries the prompt the person asked for and never the stored
  // draft, whose owner may be a different account.
  const socialReturnTo = withRemixResume(
    withPendingStartLanding(postLoginDestinationForDraft(prompt, searchParams), pendingNonce),
    pendingRemix?.itemId,
  );
  const nativeSocial = useNativeSocialLogin(socialReturnTo);
  // The native shell offers only direct providers advertised by the worker; it never enters the broker flow.
  const showSocial =
    admissionMode === "public" &&
    (mode === "login" || mode === "register") &&
    !registerSuccess &&
    (!nativeShell || nativeSocial.available);
  const visibleSocialProviders = nativeShell
    ? SOCIAL_PROVIDERS.map((provider) => provider.id).filter((provider) => nativeSocial.providers.includes(provider))
    : SOCIAL_PROVIDERS.map((provider) => provider.id);
  const shownSocialNoticeMessage = nativeSocial.notice ?? socialNotice?.message;
  const socialNoticeInformational = nativeSocial.notice
    ? nativeSocial.informational
    : socialNotice?.informational === true;

  if (qrOpen) {
    return (
      <AuthScene heading={heading} description={description}>
        <QrWebSignInMode onClose={() => setQrMode(false)} />
      </AuthScene>
    );
  }

  return (
    // Waiting for the email confirmation, the card is about the inbox, not the form it came from.
    <AuthScene
      heading={registerSuccess ? "Check your email" : heading}
      description={registerSuccess ? <CheckEmailDescription email={registeredEmail} /> : description}
      icon={registerSuccess ? <CheckEmailIcon /> : undefined}
    >
      {showSocial && shownSocialNoticeMessage ? (
        socialNoticeInformational ? (
          <Alert className="mb-5">
            <AlertDescription>{shownSocialNoticeMessage}</AlertDescription>
          </Alert>
        ) : (
          <div role="alert" className={`mb-5 ${AUTH_ERROR_CLASS}`}>
            {shownSocialNoticeMessage}
          </div>
        )
      ) : null}
      {mode === "login" && isImpersonationEndedNotice(searchParams) ? (
        <div
          role="status"
          className="mb-5 rounded-2xl bg-muted/60 px-4 py-3 text-sm text-foreground ring-1 ring-border/70"
        >
          {IMPERSONATION_ENDED_MESSAGE}
        </div>
      ) : null}
      {hasDraft && (mode === "login" || mode === "register") ? (
        <div className="mb-5 rounded-2xl bg-muted/60 px-4 py-3 text-sm text-muted-foreground ring-1 ring-border/70">
          <p className="font-medium text-foreground">Your prompt is saved.</p>
          <p className="mt-1 line-clamp-2">{savedPrompt}</p>
        </div>
      ) : null}
      {pendingRemix && (mode === "login" || mode === "register") ? (
        <div className="mb-5 rounded-2xl bg-muted/60 px-4 py-3 text-sm text-muted-foreground ring-1 ring-border/70">
          <p className="font-medium text-foreground">Your Remix is saved.</p>
          <p className="mt-1 line-clamp-2">
            {pendingRemix.title ? `“${pendingRemix.title}” is` : "The project is"} added to your message once you are
            in.
          </p>
        </div>
      ) : null}
      {registerSuccess ? (
        <>
          {hasDraft || pendingRemix ? (
            <p className="mb-3 text-center text-sm leading-6 text-muted-foreground">
              Open the link in this browser and {pendingRemix ? "your Remix" : "your prompt"} will be waiting.
            </p>
          ) : null}
          <CheckEmailNotice onChangeEmail={() => switchMode("register")} />
        </>
      ) : resetSuccess ? (
        <div className="py-4 text-center">
          <p className="mb-2 text-lg font-semibold text-emerald-700">Password updated</p>
          <p className="text-sm leading-6 text-muted-foreground">You can now sign in with your new password.</p>
          <p className="mt-3 text-sm leading-6 text-muted-foreground">
            Return to Awesomic from your Home Screen to continue.
          </p>
          <button
            type="button"
            onClick={() => switchMode("login")}
            className="mt-5 min-h-11 cursor-pointer text-sm font-medium text-foreground hover:text-accent-hover"
          >
            Go to Sign in
          </button>
        </div>
      ) : resetMessage ? (
        <div className="py-4 text-center">
          <p className="mb-2 text-lg font-semibold text-emerald-700">Check your inbox</p>
          <p className="text-sm leading-6 text-muted-foreground">{resetMessage}</p>
          {linkEmail ? (
            <Button
              type="button"
              variant="outline"
              className="mt-5 min-h-11 w-full rounded-xl bg-background/60 text-sm"
              onClick={() => void resendLink()}
            >
              Resend link
            </Button>
          ) : null}
          {linkEmail && linkResent ? (
            // The server sends at most one email a minute, so a quick resend may not send a new one.
            <p className="mt-3 text-sm text-muted-foreground">
              Requested. If nothing arrives in a minute, request it again.
            </p>
          ) : null}
          {linkEmail && formError ? (
            <p role="alert" className={`mt-3 ${AUTH_ERROR_CLASS}`}>
              {formError}
            </p>
          ) : null}
          {resetUrl ? (
            <a
              href={resetUrl}
              className="mt-5 inline-flex min-h-11 items-center text-sm font-medium text-foreground hover:text-accent-hover"
            >
              Open reset link
            </a>
          ) : null}
          <button
            type="button"
            onClick={() => switchMode("login")}
            className="mt-2 min-h-11 w-full cursor-pointer text-sm text-muted-foreground hover:text-foreground"
          >
            Back to Sign in
          </button>
        </div>
      ) : mode === "login" ? (
        <>
          <LoginForm
            onSubmit={handleLogin}
            onForgotPassword={() => switchMode("forgot")}
            errorMessage={errorMessage}
            renderAlternative={showQr && nativeShell ? <QrNativeScanOption /> : undefined}
            defaultEmail={readPrefilledEmail(searchParams)}
          />
          <MovedFromMarketplaceNotice onForgotPassword={() => switchMode("forgot")} />
        </>
      ) : mode === "register" ? (
        <RegisterForm
          onSubmit={handleRegister}
          errorMessage={errorMessage}
          requireTermsConsent={nativeShell}
          draft={registerDraft}
          defaultEmail={readPrefilledEmail(searchParams)}
        />
      ) : mode === "forgot" ? (
        <ForgotForm onSubmit={handleForgot} onBack={() => switchMode("login")} errorMessage={errorMessage} />
      ) : (
        <ResetForm onSubmit={handleReset} onBack={() => switchMode("login")} errorMessage={errorMessage} />
      )}
      {showSocial ? (
        <SocialLoginButtons
          providers={visibleSocialProviders}
          returnTo={socialReturnTo}
          {...(nativeShell ? { onStart: nativeSocial.onStart } : {})}
        />
      ) : null}
      {showQr && !nativeShell ? <QrWebSignInOption onOpen={() => setQrMode(true)} /> : null}
      {/* The iOS app asks for the explicit tick inside the Create account form instead. */}
      {mode === "register" && !registerSuccess && !nativeShell ? <TermsNotice className="mt-6" /> : null}
      {/* Signing in to an existing account only needs a quiet reminder, never a tick. */}
      {mode === "login" && nativeShell ? <TermsNotice action="signing in" className="mt-6" /> : null}
      {admissionMode === "public" && !registerSuccess && (mode === "login" || mode === "register") ? (
        <p className="mt-4 text-center text-sm text-muted-foreground">
          {mode === "login" ? "New to Awesomic? " : "Already have an account? "}
          <button
            type="button"
            onClick={() => switchMode(mode === "login" ? "register" : "login")}
            className="min-h-11 cursor-pointer font-medium text-foreground hover:text-accent-hover"
          >
            {mode === "login" ? "Create account" : "Sign in"}
          </button>
        </p>
      ) : null}
      {/* In the app: a signed-out Super (or Studio) can always switch back. Renders nothing elsewhere. */}
      {nativeShell && mode === "login" ? (
        <EnvironmentSwitcher title="Other environments" othersOnly className="mt-5" />
      ) : null}
    </AuthScene>
  );
}
