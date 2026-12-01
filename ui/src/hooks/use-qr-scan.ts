import { useCallback, useEffect } from "react";
import { type NavigateFunction, useNavigate } from "react-router-dom";
import { toast } from "sonner";
import { isConnectReturnTo } from "../lib/connect-return-to";
import {
  allowedHostOrigins,
  canScanQrCode,
  canSwitchHost,
  scanNativeQrCode,
  switchNativeHost,
  takeNativePendingScan,
} from "../lib/native-qr-bridge";
import { LOGIN_PATH } from "../lib/new-task-draft";
import { holdQrApproval, takeHeldQrApproval } from "../lib/qr-held-approval";
import { environmentName, parseQrLoginPayload, QR_APPROVE_PATH, QR_LOGIN_PATH } from "../lib/qr-login-code";
import { canOpenIOSSettings, isNativeShell, openIOSSettings } from "../lib/runtime-platform";
import { useAuthStore } from "../stores/auth-store";

export const NOT_A_SIGN_IN_CODE_MESSAGE = "That isn't an Awesomic sign-in code";

/** Router state carried to `/qr` (claim an offer) and `/qr/approve` (approve a request). */
export interface QrClaimRouteState {
  kind: "offer";
  code: string;
}
export interface QrApproveRouteState {
  code: string;
}

/**
 * Sends a scanned value where it belongs. Same host: an offer opens the claim
 * screen, a request opens the approve screen (after sign-in when signed out). Another allowlisted host: the app
 * restarts there and routes the scan on arrival. Anything else is refused.
 * The code travels in router state or native memory only, never in a URL.
 */
export async function routeScannedQrValue(value: string, navigate: NavigateFunction, signedIn: boolean): Promise<void> {
  // A new scan supersedes any code still waiting for sign-in, so an older request can never open later.
  takeHeldQrApproval();
  const currentOrigin = window.location.origin;
  const payload = parseQrLoginPayload(value, await allowedHostOrigins(currentOrigin));
  if (!payload) {
    toast.error(NOT_A_SIGN_IN_CODE_MESSAGE);
    return;
  }
  if (payload.origin !== currentOrigin) {
    if (!canSwitchHost()) {
      const name = environmentName(payload.origin);
      // An app built before the host switch cannot move either; a newer app can. A browser
      // tab never carries the code across, so it says where the code belongs.
      toast.error(`That code is for ${name}`, {
        description: isNativeShell()
          ? `Update the Awesomic app to switch to ${name} from here. Until then, open ${new URL(payload.origin).host} in your browser.`
          : `Open ${new URL(payload.origin).host} on this device, sign in, and scan it there.`,
      });
      return;
    }
    if (!(await switchNativeHost({ origin: payload.origin, pendingScan: value }))) {
      toast.error("Couldn't switch to that environment. Try again.");
    }
    return;
  }
  if (payload.kind === "offer") {
    navigate(QR_LOGIN_PATH, { state: { kind: "offer", code: payload.code } satisfies QrClaimRouteState });
    return;
  }
  if (!signedIn) {
    // Approving needs an account here. Keep the scan and finish it right after sign-in.
    holdQrApproval(payload.code);
    toast.info(`Sign in to ${environmentName(currentOrigin)} to approve the device you scanned`);
    navigate(LOGIN_PATH);
    return;
  }
  navigate(QR_APPROVE_PATH, { state: { code: payload.code } satisfies QrApproveRouteState });
}

/** The native "Scan QR code" action: camera, then routing. Null when the shell cannot scan. */
export function useQrScan(): (() => Promise<void>) | null {
  const navigate = useNavigate();
  const scan = useCallback(async () => {
    const result = await scanNativeQrCode();
    if (result.status === "scanned") {
      await routeScannedQrValue(result.value, navigate, useAuthStore.getState().user !== null);
      return;
    }
    if (result.status === "unavailable") {
      // iOS reports a denied camera here; Android (no camera permission) a scanner that is
      // still downloading or missing Google Play services. One message covers both.
      toast.error("Couldn't open the scanner", {
        description: "If Awesomic can't use the camera, allow it in Settings. Otherwise try again in a moment.",
        ...(canOpenIOSSettings() ? { action: { label: "Settings", onClick: () => void openIOSSettings() } } : {}),
      });
    }
    // Cancelled: the person closed the scanner. Nothing to say.
  }, [navigate]);
  return canScanQrCode() ? scan : null;
}

let pendingScanTaken = false;

/** The slice of the auth store a carried-over scan needs: who is signed in, and whether that is known yet. */
type SessionSource = Pick<typeof useAuthStore, "getState" | "subscribe">;

/** Resolves once the app's first session check has answered, so "signed in" is known. */
function sessionCheckSettled(auth: SessionSource): Promise<void> {
  if (!auth.getState().isLoading) return Promise.resolve();
  return new Promise((resolve) => {
    const unsubscribe = auth.subscribe((state) => {
      if (state.isLoading) return;
      unsubscribe();
      resolve();
    });
  });
}

/**
 * After a host switch, routes the scan the person made on the other host. Once per
 * app start. A cold start has no user yet, so a request waits for the session check
 * instead of being refused as signed out.
 */
export async function routePendingNativeScan(
  navigate: NavigateFunction,
  auth: SessionSource = useAuthStore,
): Promise<void> {
  if (pendingScanTaken) return;
  pendingScanTaken = true;
  const value = await takeNativePendingScan();
  if (!value) return;
  await sessionCheckSettled(auth);
  await routeScannedQrValue(value, navigate, auth.getState().user !== null);
}

/**
 * A social sign-in returns through a full page load straight to the app, never past
 * the sign-in page's `navigateAfterAuth`. So when the app starts, after the session
 * check, a signed-in app opens the approve screen for a code held before signing in
 * (taking the code is one-shot, so a repeated call does nothing).
 * Signed out, the hold stays for the sign-in that follows.
 */
export async function resumeHeldQrApprovalOnStart(
  navigate: NavigateFunction,
  auth: SessionSource = useAuthStore,
): Promise<void> {
  await sessionCheckSettled(auth);
  if (auth.getState().user === null) return;
  const code = takeHeldQrApproval();
  // As in `navigateAfterAuth`, a connect consent in flight wins and the hold is dropped.
  if (isConnectReturnTo(`${window.location.pathname}${window.location.search}`)) return;
  if (code) navigate(QR_APPROVE_PATH, { replace: true, state: { code } satisfies QrApproveRouteState });
}

/** Mounted once in App: picks up a scan carried over a host switch or held through a social sign-in. */
export function usePendingNativeScanRoute(): void {
  const navigate = useNavigate();
  useEffect(() => {
    void routePendingNativeScan(navigate);
    void resumeHeldQrApprovalOnStart(navigate);
  }, [navigate]);
}
