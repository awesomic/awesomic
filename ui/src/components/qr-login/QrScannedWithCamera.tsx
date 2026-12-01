import { Download, ScanLine } from "lucide-react";
import { Link } from "react-router-dom";
import { AUTH_PRIMARY_BUTTON_CLASS } from "@/components/auth/AuthForms";
import { AuthScene } from "@/components/auth/AuthScene";
import { Button } from "@/components/ui";
import {
  DOWNLOAD_PAGE_PATH,
  type DownloadNavigatorValue,
  detectDownloadPlatform,
  mobileAppHref,
} from "@/lib/download-apps";
import { useInternalAdmissionMode } from "@/lib/internal-admission";
import { SIGNUP_PATH } from "@/lib/new-task-draft";

/**
 * A login-page QR opened by a phone's own camera instead of the app. The code only
 * works from the signed-in app, so the page points the person there: get the app
 * for this phone, or create an account first. Store links come from the download
 * catalog (`mobileAppHref`); other devices get the download page.
 */
export function QrScannedWithCamera({ navigatorValue }: { navigatorValue?: DownloadNavigatorValue | null }) {
  const admissionMode = useInternalAdmissionMode();
  const runtimeNavigator = navigatorValue ?? (typeof navigator === "undefined" ? null : navigator);
  const platform = detectDownloadPlatform(runtimeNavigator);
  const href = platform === "ios" || platform === "android" ? mobileAppHref(platform) : DOWNLOAD_PAGE_PATH;
  const cta =
    platform === "ios" ? "Get the iPhone app" : platform === "android" ? "Get the Android app" : "Get the Awesomic app";

  return (
    <AuthScene
      heading="Use the Awesomic app"
      description="This code signs in the computer that shows it. Scan it from the app on a phone where you're signed in."
    >
      <div className="flex flex-col gap-3">
        <Button asChild className={`${AUTH_PRIMARY_BUTTON_CLASS} w-full`}>
          {!href.startsWith("/") ? (
            <a href={href} target="_blank" rel="noreferrer">
              <Download className="size-4" />
              {cta}
            </a>
          ) : (
            <Link to={href}>
              <Download className="size-4" />
              {cta}
            </Link>
          )}
        </Button>
        <p className="flex items-start gap-2 text-sm leading-5 text-muted-foreground">
          <ScanLine aria-hidden="true" className="mt-0.5 size-4 shrink-0" />
          Already have it? Open the app, tap your account, then Scan QR code.
        </p>
      </div>
      {admissionMode === "public" ? (
        <p className="mt-6 text-center text-sm text-muted-foreground">
          New to Awesomic?{" "}
          <Link to={SIGNUP_PATH} className="font-medium text-foreground underline-offset-4 hover:underline">
            Create account
          </Link>
        </p>
      ) : null}
    </AuthScene>
  );
}
