import { useEffect, useRef, useState } from "react";
import { Navigate, useLocation } from "react-router-dom";
import { ApiError } from "@/api/client";
import {
  getOAuthAuthorizeContext,
  type OAuthAuthorizeContext,
  type OAuthConsentScope,
  postOAuthConsent,
} from "@/api/connect";
import {
  Button,
  Card,
  CardContent,
  Checkbox,
  Empty,
  EmptyContent,
  EmptyDescription,
  EmptyHeader,
  EmptyTitle,
  Skeleton,
} from "@/components/ui";
import { normalizeConnectReturnTo } from "@/lib/connect-return-to";
import { HOSTING_COPY } from "@/lib/credits-name";
import { accountLabel } from "@/lib/display-email";
import { useAuthStore } from "@/stores/auth-store";

type PageError = "expired" | "invalid" | "transient" | "unauthorized" | null;

function isConsentExpired(error: unknown): boolean {
  if (!(error instanceof ApiError) || error.status !== 403 || !error.body || typeof error.body !== "object")
    return false;
  return (error.body as { error_description?: unknown }).error_description === "consent expired";
}

function classifyError(error: unknown): Exclude<PageError, null> {
  if (isConsentExpired(error)) return "expired";
  if (!(error instanceof ApiError)) return "transient";
  if (error.status === 401) return "unauthorized";
  if (error.status === 429 || error.status >= 500) return "transient";
  return "invalid";
}

function displayedClientName(name: string): string {
  const characters = [...name];
  return characters.length > 40 ? `${characters.slice(0, 40).join("")}…` : name;
}

function displayedRedirectHost(redirectUri: string): string {
  try {
    const url = new URL(redirectUri);
    // An app link's host is chosen by whoever registered it, so show the whole link, not just the host.
    if (url.protocol !== "http:" && url.protocol !== "https:") return `the app link ${url.href}`;
    return ["127.0.0.1", "localhost", "[::1]"].includes(url.hostname) ? `this computer (${url.host})` : url.host;
  } catch {
    return "unknown host";
  }
}

function redirectMatchesContext(redirectTo: string, redirectUri: string): boolean {
  try {
    const actual = new URL(redirectTo);
    const expected = new URL(redirectUri);
    return (
      actual.protocol === expected.protocol && actual.host === expected.host && actual.pathname === expected.pathname
    );
  } catch {
    return false;
  }
}

function LogoHeader() {
  return (
    <div className="mb-8 flex flex-col items-center">
      <div className="mb-4 size-16 overflow-hidden rounded-2xl bg-white shadow-sm ring-1 ring-foreground/5">
        <img src="/apple-touch-icon.png" alt="" className="size-full" />
      </div>
      <img src="/awesomic-logo.svg" alt="Awesomic" className="h-5 w-auto" />
    </div>
  );
}

function Loading() {
  return (
    <main className="flex min-h-screen items-center justify-center bg-background p-6" aria-busy="true">
      <div className="w-full max-w-lg">
        <LogoHeader />
        <Card aria-label="Loading approval request">
          <CardContent className="space-y-4">
            <Skeleton className="h-7 w-3/4" />
            <Skeleton className="h-10 w-full" />
            <Skeleton className="h-20 w-full" />
          </CardContent>
        </Card>
      </div>
    </main>
  );
}

function ErrorScreen({ title, description, onRetry }: { title: string; description: string; onRetry?: () => void }) {
  return (
    <main className="mx-auto flex min-h-screen max-w-lg items-center p-6">
      <div className="w-full">
        <LogoHeader />
        <Card>
          <CardContent>
            <Empty>
              <EmptyHeader>
                <EmptyTitle className="font-heading">{title}</EmptyTitle>
                <EmptyDescription>{description}</EmptyDescription>
              </EmptyHeader>
              {onRetry ? (
                <EmptyContent>
                  <Button onClick={onRetry}>Try again</Button>
                </EmptyContent>
              ) : null}
            </Empty>
          </CardContent>
        </Card>
      </div>
    </main>
  );
}

export function OAuthAuthorizePage() {
  const location = useLocation();
  const user = useAuthStore((state) => state.user);
  const isLoading = useAuthStore((state) => state.isLoading);
  const logout = useAuthStore((state) => state.logout);
  const checkSession = useAuthStore((state) => state.checkSession);
  const [context, setContext] = useState<OAuthAuthorizeContext | null>(null);
  const [error, setError] = useState<PageError>(null);
  const [submitting, setSubmitting] = useState(false);
  const [allowChat, setAllowChat] = useState(true);
  const [fetchAttempt, setFetchAttempt] = useState(0);
  const [unauthorizedRedirecting, setUnauthorizedRedirecting] = useState(false);
  const submittingRef = useRef(false);
  const unauthorizedRedirectRef = useRef(false);
  const returnTo = useRef(`${location.pathname}${location.search}`).current;
  const loginPath = `/login?returnTo=${encodeURIComponent(normalizeConnectReturnTo(returnTo))}`;
  const framed = typeof window !== "undefined" && window.top !== window.self;

  useEffect(() => {
    void fetchAttempt;
    if (!user?.id || framed) return;
    let active = true;
    setError(null);
    void getOAuthAuthorizeContext(location.search)
      .then((next) => {
        if (active) setContext(next);
      })
      .catch((caught: unknown) => {
        if (active) setError(classifyError(caught));
      });
    return () => {
      active = false;
    };
  }, [fetchAttempt, framed, location.search, user?.id]);

  useEffect(() => {
    if (error !== "unauthorized" || !user || unauthorizedRedirectRef.current) return;
    unauthorizedRedirectRef.current = true;
    setUnauthorizedRedirecting(true);
    void checkSession().then(() => window.location.assign(loginPath));
  }, [checkSession, error, loginPath, user]);

  if (framed)
    return <ErrorScreen title="Open this page directly" description="This approval page cannot be shown in a frame." />;
  if (isLoading) return <Loading />;
  if (!user) return <Navigate to={loginPath} replace />;
  if (error === "unauthorized") return unauthorizedRedirecting ? <Loading /> : null;
  if (!context && !error) return <Loading />;
  if (error === "expired")
    return (
      <ErrorScreen
        title="This approval request expired"
        description={`Go back to ${context ? displayedClientName(context.clientName) : "the app"} and press Connect again.`}
      />
    );
  if (error === "transient")
    return (
      <ErrorScreen
        title="Something went wrong"
        description="Studio couldn't check this request. Try again."
        onRetry={() => {
          setContext(null);
          setFetchAttempt((attempt) => attempt + 1);
        }}
      />
    );
  if (error || !context)
    return (
      <ErrorScreen
        title="We can't connect this app"
        description="The app sent a request Studio can't verify, so nothing was shared. Go back to the app and try again."
      />
    );

  const currentContext = context;
  const clientName = displayedClientName(currentContext.clientName);
  // A self-hosted Studio connecting to Awesomic asks for the instance pair only (never read/chat).
  const instanceRequested = currentContext.scopes.includes("instance");
  const chatRequested = currentContext.scopes.includes("chat");
  const scopes: OAuthConsentScope[] = instanceRequested
    ? ["instance", "content:read"]
    : chatRequested && allowChat
      ? ["read", "chat"]
      : ["read"];

  async function submit(approved: boolean) {
    if (submittingRef.current) return;
    submittingRef.current = true;
    setSubmitting(true);
    try {
      const result = await postOAuthConsent({ nonce: currentContext.nonce, approved, scopes: [...scopes] });
      if (!redirectMatchesContext(result.redirectTo, currentContext.redirectUri)) {
        submittingRef.current = false;
        setSubmitting(false);
        setError("invalid");
        return;
      }
      window.location.assign(result.redirectTo);
    } catch (caught) {
      submittingRef.current = false;
      setSubmitting(false);
      setError(classifyError(caught));
    }
  }

  async function switchAccount() {
    if (submittingRef.current) return;
    submittingRef.current = true;
    setSubmitting(true);
    await logout();
    window.location.assign(loginPath);
  }

  return (
    <main className="mx-auto flex min-h-screen max-w-lg flex-col justify-center bg-background p-6">
      <LogoHeader />
      <Card>
        <CardContent>
          <h1 className="font-heading text-2xl font-semibold">
            <strong>{clientName}</strong> wants to use your Awesomic Studio account
          </h1>
          <p className="mt-4 break-all rounded-lg bg-muted px-3 py-2 font-mono text-sm text-muted-foreground">
            Sends you back to {displayedRedirectHost(currentContext.redirectUri)}
          </p>
          <p className="mt-2 text-sm text-muted-foreground">Only approve apps you recognise.</p>

          <p className="mt-6 text-sm font-medium">This will let it:</p>
          <ul className="mt-3 space-y-4 text-sm">
            {instanceRequested ? (
              <>
                <li>Link this Studio to your Awesomic team</li>
                <li>Bring Awesomic skills, apps and trends to it</li>
                <li className="text-muted-foreground">It can&apos;t see your projects, files or chats.</li>
              </>
            ) : (
              <li>See your projects, files and chats</li>
            )}
            {chatRequested ? (
              <li>
                <label className="flex items-start gap-3">
                  <Checkbox
                    className="mt-0.5"
                    checked={allowChat}
                    onCheckedChange={(checked) => setAllowChat(checked === true)}
                    disabled={submitting}
                    aria-describedby="chat-permission-description"
                  />
                  <span className="font-medium">{HOSTING_COPY.connectChatPermission}</span>
                </label>
                <span id="chat-permission-description" className="ml-8 mt-1 block text-muted-foreground">
                  Start chats for you. Each chat runs a Studio agent that can edit your files and publish sites for that
                  project. {HOSTING_COPY.connectChatCost}
                </span>
              </li>
            ) : null}
            <li className="text-muted-foreground">
              It can&apos;t see your passwords or app logins, or change your billing or team.
            </li>
          </ul>

          <p className="mt-6 text-sm text-muted-foreground">
            Signed in as <span className="font-medium text-foreground">{accountLabel(user)}</span> · Not you?{" "}
            <Button type="button" variant="link" className="h-auto p-0" disabled={submitting} onClick={switchAccount}>
              Switch account
            </Button>
          </p>
          <p className="mt-6 text-xs text-muted-foreground">
            You can disconnect any time in Settings → Agent → Connect agents.
          </p>
        </CardContent>
      </Card>
      <div
        className="sticky bottom-0 z-10 mt-4 flex gap-3 border-t bg-background p-4"
        style={{ paddingBottom: "max(1rem, env(safe-area-inset-bottom))" }}
      >
        <Button className="flex-1" disabled={submitting} onClick={() => void submit(true)}>
          Approve
        </Button>
        <Button className="flex-1" variant="outline" disabled={submitting} onClick={() => void submit(false)}>
          Cancel
        </Button>
      </div>
    </main>
  );
}
