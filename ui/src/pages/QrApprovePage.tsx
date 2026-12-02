import { TriangleAlert } from "lucide-react";
import { type ReactNode, useEffect, useState } from "react";
import { Navigate, useLocation, useNavigate } from "react-router-dom";
import { inspectQrApproval, isQrCodeGone, type QrApprovalInspect } from "@/api/qr-login";
import { QrApproveForm, type QrApproveOutcome, QrApproveOutcomeView } from "@/components/qr-login/QrApproveForm";
import { Alert, AlertDescription, Button, Card, CardContent, Skeleton } from "@/components/ui";
import { useNow } from "@/hooks/use-qr-login";
import type { QrApproveRouteState } from "@/hooks/use-qr-scan";
import { accountLabel } from "@/lib/display-email";
import { STUDIO_HOME_PATH } from "@/lib/new-task-draft";
import { environmentName, formatRequestedAgo, parseQrFragment } from "@/lib/qr-login-code";
import { useAuthStore } from "@/stores/auth-store";

function readCode(state: unknown): string | null {
  const code = (state as Partial<QrApproveRouteState> | null)?.code;
  return typeof code === "string" ? (parseQrFragment(`#r.${code}`)?.code ?? null) : null;
}

/** A phone-first single card with room for the safe areas. */
function Screen({ children }: { children: ReactNode }) {
  return (
    <main className="flex min-h-app-screen items-center justify-center bg-background pl-[max(1rem,var(--app-inset-left))] pt-[max(1.5rem,var(--app-inset-top))] pr-[max(1rem,var(--app-inset-right))] pb-[max(1.5rem,var(--app-inset-bottom))]">
      <Card className="w-full max-w-sm">
        <CardContent className="flex flex-col gap-5">{children}</CardContent>
      </Card>
    </main>
  );
}

/**
 * `/qr/approve`: the signed-in device approves a sign-in request it scanned. The
 * code arrives in router state only, never in the address, and is dropped from
 * history on arrival.
 */
export function QrApprovePage() {
  const location = useLocation();
  const navigate = useNavigate();
  const [code] = useState(() => readCode(location.state));
  const framed = typeof window !== "undefined" && window.top !== window.self;

  // biome-ignore lint/correctness/useExhaustiveDependencies: once, on arrival
  useEffect(() => {
    if (location.state) navigate(location.pathname, { replace: true, state: null });
  }, []);

  if (framed) {
    return (
      <Screen>
        <p className="text-center text-sm text-muted-foreground">
          Open this page directly. It can't be shown in a frame.
        </p>
      </Screen>
    );
  }
  if (!code) return <Navigate to={STUDIO_HOME_PATH} replace />;
  return <QrApproveScreen code={code} />;
}

function QrApproveScreen({ code }: { code: string }) {
  const navigate = useNavigate();
  const user = useAuthStore((state) => state.user);
  const isImpersonating = useAuthStore((state) => state.isImpersonating);
  const [request, setRequest] = useState<QrApprovalInspect | null>(null);
  const [problem, setProblem] = useState<"expired" | "error" | null>(null);
  const [outcome, setOutcome] = useState<QrApproveOutcome | null>(null);
  const now = useNow(request !== null && outcome === null);

  useEffect(() => {
    let active = true;
    inspectQrApproval(code)
      .then((next) => {
        if (active) setRequest(next);
      })
      .catch((error: unknown) => {
        if (active) setProblem(isQrCodeGone(error) ? "expired" : "error");
      });
    return () => {
      active = false;
    };
  }, [code]);

  const home = (
    <Button type="button" variant="outline" className="!h-11 w-full" onClick={() => navigate(STUDIO_HOME_PATH)}>
      Back to Awesomic
    </Button>
  );

  if (outcome || problem === "expired") {
    return (
      <Screen>
        <QrApproveOutcomeView outcome={outcome ?? "expired"} deviceLabel={request?.deviceLabel ?? "The other device"} />
        {home}
      </Screen>
    );
  }
  if (problem === "error" || isImpersonating) {
    return (
      <Screen>
        <p className="text-center text-sm text-muted-foreground">
          {isImpersonating
            ? "Stop impersonating before approving a sign-in."
            : "Couldn't check this code. Start again on the other device."}
        </p>
        {home}
      </Screen>
    );
  }
  if (!request || !user) {
    return (
      <Screen>
        <div className="flex flex-col gap-3" aria-busy="true">
          <Skeleton className="h-7 w-3/4" />
          <Skeleton className="h-4 w-1/2" />
          <Skeleton className="h-16 w-full" />
        </div>
      </Screen>
    );
  }

  return (
    <Screen>
      <div className="flex flex-col gap-1 text-center">
        <h1 className="font-heading text-xl font-semibold text-foreground">Sign in on {request.deviceLabel}?</h1>
        <p className="text-sm text-muted-foreground">Requested {formatRequestedAgo(request.createdAt, now)}</p>
        <p className="text-sm text-muted-foreground">
          as <span className="font-medium text-foreground">{accountLabel(user)}</span> on{" "}
          {environmentName(window.location.origin)}
        </p>
      </div>
      <Alert>
        <TriangleAlert aria-hidden="true" />
        <AlertDescription>
          Only approve your own device, right in front of you. Never approve a code that a website, message or person
          asked you to scan.
        </AlertDescription>
      </Alert>
      <QrApproveForm code={code} onDone={setOutcome} />
    </Screen>
  );
}
