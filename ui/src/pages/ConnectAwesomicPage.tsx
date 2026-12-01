import { useCallback, useEffect, useState } from "react";
import { Navigate, useNavigate, useSearchParams } from "react-router-dom";
import { type AwesomicPreflight, preflightAwesomic, skipAwesomicConnect, startAwesomicConnect } from "@/api/awesomic";
import { AuthScene } from "@/components/auth/AuthScene";
import { Alert, AlertDescription, Button } from "@/components/ui";
import { CONNECT_AWESOMIC_PATH } from "@/lib/awesomic-paths";
import { HOME_PATH } from "@/lib/new-task-draft";
import { useAwesomicConnectionStore } from "@/stores/awesomic-connection-store";

type FailedReason = Extract<AwesomicPreflight, { ok: false }>["reason"];
type Phase = "checking" | "ready" | "redirecting" | "returned_failed" | FailedReason;

/** What the admin reads when Connect cannot run. */
export const AWESOMIC_PREFLIGHT_COPY: Record<FailedReason, string> = {
  unreachable: "Awesomic can't be reached from this Studio right now.",
  own_url: "Connect needs HTTPS or localhost — set PUBLIC_APP_URL to https://… or open the Studio at http://localhost",
  encryption_not_configured:
    "This Studio has no SOMIC_SECRET_ENC_KEY, so it can't keep the connection. Run ./awesomic setup, then try again.",
};

export const AWESOMIC_SKIP_FAILED_COPY = "This Studio couldn't save that choice. Try again.";

export const AWESOMIC_TRY_AGAIN_COPY =
  "Connecting didn't finish. Only an owner of an Awesomic team can connect a Studio — sign in as a team owner and try again.";

/**
 * The full-screen first-run step for the Studio's admin: connect a free Awesomic account.
 * "Continue without Awesomic" is always offered once the pre-flight has answered: the Studio works
 * without it (docs/self-hosting.md), and Settings → Awesomic connects later. A cancelled or failed
 * consent comes back here with "Try again", which runs the pre-flight again.
 */
export function ConnectAwesomicPage() {
  const navigate = useNavigate();
  const [params, setParams] = useSearchParams();
  const outcome = params.get("awesomic");
  const connection = useAwesomicConnectionStore((s) => s.connection);
  const load = useAwesomicConnectionStore((s) => s.load);
  const setConnection = useAwesomicConnectionStore((s) => s.setConnection);
  const [phase, setPhase] = useState<Phase>(outcome === "failed" ? "returned_failed" : "checking");
  const [skip, setSkip] = useState<"idle" | "saving" | "failed">("idle");

  const check = useCallback(async () => {
    setPhase("checking");
    const result = await preflightAwesomic().catch((): AwesomicPreflight => ({ ok: false, reason: "unreachable" }));
    setPhase(result.ok ? "ready" : result.reason);
  }, []);

  useEffect(() => {
    if (outcome === "connected") {
      void load().then(() => navigate(HOME_PATH, { replace: true }));
      return;
    }
    if (outcome !== "failed") void check();
  }, [outcome, load, navigate, check]);

  useEffect(() => {
    void load();
  }, [load]);

  if (connection && (!connection.enabled || !connection.canManage)) return <Navigate to={HOME_PATH} replace />;

  async function connect() {
    setPhase("redirecting");
    const result = await startAwesomicConnect(CONNECT_AWESOMIC_PATH).catch(
      (): AwesomicPreflight => ({ ok: false, reason: "unreachable" }),
    );
    if (result.ok && result.authorizeUrl) window.location.assign(result.authorizeUrl);
    else setPhase(result.ok ? "unreachable" : result.reason);
  }

  async function tryAgain() {
    // Clearing the returned outcome re-runs the pre-flight through the effect above.
    if (outcome) setParams({}, { replace: true });
    else await check();
  }

  async function continueWithout() {
    setSkip("saving");
    const saved = await skipAwesomicConnect().catch(() => null);
    if (!saved) {
      setSkip("failed");
      return;
    }
    setConnection(saved);
    navigate(HOME_PATH, { replace: true });
  }

  const failed = phase === "unreachable" || phase === "own_url" || phase === "encryption_not_configured";
  return (
    <AuthScene
      heading="Connect Awesomic"
      description="Free. Brings Awesomic skills, apps and trends to everyone on this Studio."
    >
      <div className="flex flex-col gap-4" data-testid="connect-awesomic-step">
        {phase === "returned_failed" ? (
          <Alert variant="destructive">
            <AlertDescription>{AWESOMIC_TRY_AGAIN_COPY}</AlertDescription>
          </Alert>
        ) : null}
        {failed ? (
          <Alert variant="destructive">
            <AlertDescription>{AWESOMIC_PREFLIGHT_COPY[phase]}</AlertDescription>
          </Alert>
        ) : null}
        {skip === "failed" ? (
          <Alert variant="destructive">
            <AlertDescription>{AWESOMIC_SKIP_FAILED_COPY}</AlertDescription>
          </Alert>
        ) : null}
        {phase === "ready" || phase === "redirecting" ? (
          <>
            <p className="text-sm text-muted-foreground">
              Sign in to Awesomic or create an account, then pick the team this Studio belongs to. You need to be an
              owner of that team.
            </p>
            <Button size="lg" onClick={connect} disabled={phase === "redirecting" || skip === "saving"}>
              {phase === "redirecting" ? "Opening Awesomic…" : "Connect Awesomic"}
            </Button>
          </>
        ) : null}
        {phase === "checking" ? <p className="text-center text-sm text-muted-foreground">Checking Awesomic…</p> : null}
        {phase === "returned_failed" || phase === "unreachable" ? (
          <Button size="lg" onClick={tryAgain}>
            Try again
          </Button>
        ) : null}
        {phase === "checking" ? null : (
          <Button
            size="lg"
            variant="ghost"
            onClick={continueWithout}
            disabled={phase === "redirecting" || skip === "saving"}
          >
            Continue without Awesomic
          </Button>
        )}
      </div>
    </AuthScene>
  );
}
