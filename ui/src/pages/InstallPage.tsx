import { Loader2, RotateCw } from "lucide-react";
import { type FormEvent, type ReactElement, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Link, useLocation, useNavigate } from "react-router-dom";
import { installApi, signinCodeApi } from "@/api/auth";
import { AuthScene } from "@/components/auth/AuthScene";
import { CopyCommand } from "@/components/connect-model/connect-model-parts";
import { Button, Field, FieldLabel, Input, Separator } from "@/components/ui";
import {
  AWESOMIC_OPEN_COMMAND,
  type InstallFailure,
  type InstallLink,
  installFailure,
  readInstallLink,
} from "@/lib/install-link";
import { useInstallRequired } from "@/lib/install-state";
import { HOME_PATH } from "@/lib/new-task-draft";
import { EXPLORE_PATH } from "@/lib/new-task-path";
import { useAuthStore } from "@/stores/auth-store";

type Phase = { name: "idle" } | { name: "opening" } | { name: "failed"; failure: InstallFailure };

/**
 * First run, with no form: the setup link (`#code=`) claims the Studio and the owner lands in
 * the app; the `./awesomic open` link (`#signin=`) signs the owner back in. Either way the page
 * says "You're in" and opens the workspace. Every failure offers one tap or one command.
 */
export function InstallPage(): ReactElement | null {
  const required = useInstallRequired();
  const location = useLocation();
  const navigate = useNavigate();
  // Read from the router on every change: a fresh `#signin=` opened in this same tab (after an
  // expired one) is a new attempt, not a remount.
  const link = useMemo(() => readInstallLink(location.hash), [location.hash]);
  const [phase, setPhase] = useState<Phase>(() => (link ? { name: "opening" } : { name: "idle" }));
  const attemptedRef = useRef(new Set<string>());
  const lastAttemptRef = useRef<InstallLink>(link);

  const open = useCallback(
    async (target: Exclude<InstallLink, null>) => {
      lastAttemptRef.current = target;
      setPhase({ name: "opening" });
      try {
        const session =
          target.kind === "setup" ? await installApi({ setupCode: target.code }) : await signinCodeApi(target.code);
        useAuthStore.getState().adoptVerifiedSession(session.user, session.token);
        // The first screen is the composer: the owner types a first prompt right away.
        navigate(EXPLORE_PATH, { replace: true });
      } catch (error) {
        setPhase({ name: "failed", failure: installFailure(error) });
      }
    },
    [navigate],
  );

  // One attempt per code: each is single-use, so asking twice would only fail. The code leaves the
  // address bar through the router at once, so it stays out of history and shared screenshots.
  useEffect(() => {
    if (!link) return;
    navigate({ pathname: location.pathname, search: location.search, hash: "" }, { replace: true });
    const key = `${link.kind}:${link.code}`;
    if (attemptedRef.current.has(key)) return;
    attemptedRef.current.add(key);
    void open(link);
  }, [link, open, navigate, location.pathname, location.search]);

  if (phase.name === "opening") {
    return (
      <AuthScene heading="You're in." description="Opening your workspace…">
        <div className="flex justify-center" role="status" aria-label="Opening your workspace">
          <Loader2 className="size-5 animate-spin text-muted-foreground" aria-hidden />
        </div>
      </AuthScene>
    );
  }
  if (phase.name === "failed") {
    const last = lastAttemptRef.current;
    return <InstallRecovery failure={phase.failure} onRetry={last ? () => void open(last) : null} onCode={open} />;
  }
  // An installed Studio: its owner may have no password yet, so the way in is the open command.
  if (required === false) return <InstallRecovery failure="already_set_up" onRetry={null} onCode={open} />;
  if (required === null) return null;
  return <SetupCodeScreen onCode={open} />;
}

function OpenCommand(): ReactElement {
  return <CopyCommand command={AWESOMIC_OPEN_COMMAND} label="Copy the open command" />;
}

/** No link in hand: the command opens one; a pasted setup code works too. */
function SetupCodeScreen({
  onCode,
  heading = "Open your setup link",
  description = "Run this on the server. It opens Awesomic, signed in.",
}: {
  onCode: (link: { kind: "setup"; code: string }) => void;
  heading?: string;
  description?: string;
}): ReactElement {
  const [code, setCode] = useState("");
  function submit(event: FormEvent) {
    event.preventDefault();
    if (code.trim()) onCode({ kind: "setup", code: code.trim() });
  }
  return (
    <AuthScene heading={heading} description={description}>
      <div className="flex flex-col gap-4" data-testid="install-open">
        <OpenCommand />
        <Separator />
        <form className="flex flex-col gap-2" onSubmit={submit}>
          <Field>
            <FieldLabel htmlFor="install-code">Or paste your setup code</FieldLabel>
            <Input
              id="install-code"
              autoComplete="one-time-code"
              placeholder="XXXX-XXXX-XXXX"
              value={code}
              onChange={(event) => setCode(event.target.value)}
            />
          </Field>
          <Button type="submit" variant="outline" disabled={!code.trim()}>
            Continue
          </Button>
        </form>
      </div>
    </AuthScene>
  );
}

function InstallRecovery({
  failure,
  onRetry,
  onCode,
}: {
  failure: InstallFailure;
  onRetry: (() => void) | null;
  onCode: (link: { kind: "setup"; code: string }) => void;
}): ReactElement {
  const signedIn = useAuthStore((state) => state.user !== null);
  if (failure === "setup_expired") {
    return (
      <SetupCodeScreen
        onCode={onCode}
        heading="Get a fresh link"
        description="That setup link was already used. No problem. Run this on the server for a fresh one."
      />
    );
  }
  if (failure === "retry") {
    return (
      <AuthScene heading="Try that again" description="We couldn't reach your Studio just now. No problem.">
        <div className="flex flex-col gap-3" data-testid="install-retry">
          {onRetry ? (
            <Button size="lg" onClick={onRetry}>
              <RotateCw /> Try again
            </Button>
          ) : null}
          <p className="text-center text-xs text-muted-foreground">Still stuck? Run this on the server:</p>
          <OpenCommand />
        </div>
      </AuthScene>
    );
  }
  const already = failure === "already_set_up";
  return (
    <AuthScene
      heading={already ? "Already set up" : "Get a fresh link"}
      description={
        already
          ? "This Studio has its owner. Open it from the server with:"
          : "That sign-in link timed out or was already used. No problem. Run this on the server:"
      }
    >
      <div className="flex flex-col gap-3" data-testid="install-already">
        <OpenCommand />
        <Button asChild size="lg" variant={signedIn ? "default" : "outline"}>
          <Link to={signedIn ? HOME_PATH : "/login"} replace>
            {signedIn ? "Open my workspace" : "Sign in with email"}
          </Link>
        </Button>
      </div>
    </AuthScene>
  );
}
