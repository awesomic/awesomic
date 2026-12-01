import { useEffect, useState } from "react";
import { Link, useNavigate, useSearchParams } from "react-router-dom";
import { VERIFY_INVITE_PARAM, type VerifyEmailResponse, verifyEmailApi } from "@/api/auth";
import { AuthScene } from "@/components/auth/AuthScene";
import { consumeAuthReturnTo } from "@/lib/auth-return-to";
import { consumeConnectReturnTo } from "@/lib/connect-return-to";
import { navigateAfterAuth } from "@/lib/resume-clone-intent";
import { useAuthStore } from "@/stores/auth-store";
import { postVerifyDestinationForDraft } from "./login-redirect";

type Status = "loading" | "success" | "error" | "missing";

const verificationRequests = new Map<string, Promise<VerifyEmailResponse>>();

function verifyEmailOnce(token: string, invite: string | null): Promise<VerifyEmailResponse> {
  let request = verificationRequests.get(token);
  if (!request) {
    request = verifyEmailApi(token, invite).catch((err) => {
      verificationRequests.delete(token);
      throw err;
    });
    verificationRequests.set(token, request);
  }
  return request;
}

export function VerifyEmailPage() {
  const [searchParams] = useSearchParams();
  const navigate = useNavigate();
  const [status, setStatus] = useState<Status>("loading");
  const [errorMessage, setErrorMessage] = useState("");

  const token = searchParams.get("token");
  // The invitation the person signed up from, carried by the verify link: verifying accepts it.
  const invite = searchParams.get(VERIFY_INVITE_PARAM);

  useEffect(() => {
    if (!token) {
      setStatus("missing");
      return;
    }

    const verificationToken = token;
    let cancelled = false;

    async function verify() {
      try {
        const res = await verifyEmailOnce(verificationToken, invite);
        if (cancelled) return;
        setStatus("success");
        if ("token" in res) {
          // Server issued a session — drop straight into the app, no second
          // password prompt. The store owns both the hydration, so route guards
          // see a signed-in user immediately, and the principal-change handoff,
          // so this account cannot inherit a previous one's drafts. It also
          // persists the token itself: the handoff wipes every user-data key,
          // and a token written here first would be retired a line later and
          // gone by the next reload.
          useAuthStore.getState().adoptVerifiedSession(res.user, res.token);
          setTimeout(() => {
            if (!cancelled) {
              void navigateAfterAuth(
                navigate,
                postVerifyDestinationForDraft(
                  consumeConnectReturnTo(),
                  consumeAuthReturnTo(),
                  useAuthStore.getState().user?.id ?? null,
                ),
                useAuthStore.getState().user?.email ?? null,
              );
            }
          }, 3500);
        } else {
          // Backwards compat: older server (or unexpected shape) — bounce to login.
          setTimeout(() => {
            if (!cancelled) {
              const returnTo = consumeConnectReturnTo() ?? consumeAuthReturnTo();
              navigate(returnTo ? `/login?returnTo=${encodeURIComponent(returnTo)}` : "/login");
            }
          }, 2000);
        }
      } catch (err) {
        if (cancelled) return;
        setErrorMessage(err instanceof Error ? err.message : "Invalid or expired verification link");
        setStatus("error");
      }
    }

    verify();
    return () => {
      cancelled = true;
    };
  }, [token, invite, navigate]);

  return (
    <AuthScene heading="Verify your email" description="Confirming your link to finish signing up.">
      {status === "loading" && (
        <div className="flex flex-col items-center gap-3 py-4">
          <div className="w-6 h-6 border-2 border-foreground border-t-transparent rounded-full animate-spin" />
          <p className="text-sm text-muted-foreground">Verifying your email...</p>
        </div>
      )}

      {status === "success" && (
        <div className="py-4 text-center">
          <p className="text-foreground font-medium mb-2">Email verified!</p>
          <p className="text-sm text-muted-foreground">Logging you in...</p>
          <p className="mt-3 text-sm text-muted-foreground">Return to Awesomic from your Home Screen to continue.</p>
        </div>
      )}

      {status === "error" && (
        <div className="py-4 text-center">
          <p className="text-destructive text-sm mb-4">{errorMessage}</p>
          <Link to="/login" className="text-sm text-foreground hover:underline">
            Go to Sign In
          </Link>
        </div>
      )}

      {status === "missing" && (
        <div className="py-4 text-center">
          <p className="text-destructive text-sm mb-4">Missing verification token</p>
          <Link to="/login" className="text-sm text-foreground hover:underline">
            Go to Sign In
          </Link>
        </div>
      )}
    </AuthScene>
  );
}
