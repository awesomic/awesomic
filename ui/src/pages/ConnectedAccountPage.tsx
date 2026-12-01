import { KeyRound } from "lucide-react";
import { Link } from "react-router-dom";
import { AuthScene } from "@/components/auth/AuthScene";
import { GoogleMark } from "@/components/icons";
import { Button } from "@/components/ui";
import { SET_PASSWORD_PATH } from "@/lib/connected-account";
import { useInternalAdmissionMode } from "@/lib/internal-admission";
import { HOME_PATH } from "@/lib/new-task-draft";
import { isNativeShell } from "@/lib/runtime-platform";
import { buildSocialStartUrl } from "@/lib/social-login-start";

/**
 * Where the Marketplace sign-in lands a customer whose email already has a Studio account: one an admin
 * connected to their company, or one the self-heal must not touch. The Marketplace session is not proof
 * of that account, so it never opens it: this page offers the sign-ins that do (Google with the same
 * verified email, the Studio password, or a link to set one); the company's work joins after sign-in.
 * Google follows the sign-in page's rule: never in the iOS app.
 */
export function ConnectedAccountPage() {
  const admissionMode = useInternalAdmissionMode();
  const showGoogle = admissionMode === "public" && !isNativeShell();

  return (
    <AuthScene heading="Sign in to your account" description="You already have an Awesomic account with this email.">
      <div className="flex flex-col gap-4" data-testid="connected-account">
        <div className="flex flex-col items-center gap-3 text-center">
          <span className="flex size-10 items-center justify-center rounded-full bg-muted text-foreground">
            <KeyRound className="size-5" aria-hidden="true" />
          </span>
          <p className="text-sm leading-6 text-muted-foreground">
            For your security, sign in the way you set it up, with the same email.
          </p>
        </div>
        {showGoogle ? (
          <Button asChild size="lg">
            <a href={buildSocialStartUrl("google", HOME_PATH)} data-testid="connected-account-google">
              <GoogleMark className="size-4" />
              Continue with Google
            </a>
          </Button>
        ) : null}
        <Button asChild variant={showGoogle ? "outline" : "default"} size="lg">
          <Link to="/login">Sign in with email and password</Link>
        </Button>
        <p className="text-center text-sm text-muted-foreground">
          No password, or forgot it?{" "}
          <Link to={SET_PASSWORD_PATH} className="font-medium text-foreground underline-offset-4 hover:underline">
            Email me a link to set one
          </Link>
        </p>
      </div>
    </AuthScene>
  );
}
