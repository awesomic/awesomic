import { useEffect, useState } from "react";
import { useNavigate } from "react-router-dom";
import { confirmEmailApi, type EmailConfirmResponse, emailConfirmFailure } from "@/api/auth";
import { AuthScene } from "@/components/auth/AuthScene";
import { Alert, AlertDescription, Button } from "@/components/ui";
import { clearEmailConfirmationToken, peekEmailConfirmationToken } from "@/lib/email-confirm-token";
import { navigateAfterAuth } from "@/lib/resume-clone-intent";
import { socialLoginFailureMessage } from "@/lib/social-login-notice";
import { useAuthStore } from "@/stores/auth-store";

type Status = "loading" | "other_browser" | "expired" | "refused";
const requests = new Map<string, Promise<EmailConfirmResponse>>();

function confirmOnce(token: string): Promise<EmailConfirmResponse> {
  let pending = requests.get(token);
  if (!pending) {
    pending = confirmEmailApi(token).finally(() => {
      requests.delete(token);
    });
    requests.set(token, pending);
  }
  return pending;
}

export function ConfirmEmailPage() {
  const navigate = useNavigate();
  const [status, setStatus] = useState<Status>("loading");
  const [refusalMessage, setRefusalMessage] = useState("");
  const [token] = useState(peekEmailConfirmationToken);

  useEffect(() => {
    clearEmailConfirmationToken();
    if (!token) {
      setStatus("expired");
      return;
    }
    let cancelled = false;
    void confirmOnce(token)
      .then(async (response) => {
        if (cancelled) return;
        await useAuthStore.getState().adoptLoginResponse(response);
        if (!cancelled) await navigateAfterAuth(navigate, response.redirectTo, response.user.email);
      })
      .catch((error) => {
        if (cancelled) return;
        const failure = emailConfirmFailure(error);
        if (failure.kind === "verify_access") {
          navigate("/verify-access", { replace: true });
          return;
        }
        if (failure.kind === "refused") setRefusalMessage(socialLoginFailureMessage(failure.reason));
        setStatus(failure.kind);
      });
    return () => {
      cancelled = true;
    };
  }, [navigate, token]);

  const backToLogin = () => navigate("/login", { replace: true });
  return (
    <AuthScene heading="Confirm your email" description="Finishing your Facebook sign-in.">
      {status === "loading" ? (
        <p className="py-4 text-center text-sm text-muted-foreground">Confirming your email...</p>
      ) : (
        <div className="space-y-4 py-2">
          <Alert variant={status === "other_browser" ? "default" : "destructive"}>
            <AlertDescription>
              {status === "other_browser"
                ? "Open this link in the browser where you started signing in with Facebook."
                : status === "expired"
                  ? "This link has expired or was already used. Sign in with Facebook again."
                  : refusalMessage}
            </AlertDescription>
          </Alert>
          <Button type="button" className="w-full" onClick={backToLogin}>
            Back to Sign in
          </Button>
        </div>
      )}
    </AuthScene>
  );
}
