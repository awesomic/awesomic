import { X } from "lucide-react";
import { useMemo, useState } from "react";
import { toast } from "sonner";
import { type AppEntry, getAppsCatalog, startAppConnections } from "@/api/apps";
import { type StartedCustomMcpOAuth, startCustomMcpOAuth } from "@/api/mcp";
import { Alert, AlertDescription, Button } from "@/components/ui";
import { currentAppsShell, openInSystemBrowser } from "@/hooks/use-personal-apps";
import { canStartConnect, connectLaunchAction, NATIVE_CONNECT_UNAVAILABLE_COPY } from "@/lib/apps-connect";
import { clearPendingAppConnectScope, writePendingAppConnectScope } from "@/lib/connect-return-to";
import type { ConnectScope } from "./ScopeSplitButton";

export interface ConnectStatus {
  text: string;
  code?: string;
  url?: string;
}

interface ConnectOptions {
  toolkits?: readonly string[];
  returnTo: string;
  iosHandoffAvailable: boolean;
  /** Runs when the app needs no sign-in, so the connection already exists. */
  onInstant: () => Promise<void>;
}

const FINISH_IN_BROWSER = "Finish signing in in your browser, then return to Awesomic.";

/** Starts an app sign-in chain and sends the person to it the way the current shell allows. */
export function useAppConnect() {
  const shell = useMemo(currentAppsShell, []);
  const [busy, setBusy] = useState(false);
  const [status, setStatus] = useState<ConnectStatus | null>(null);

  /** Resolves true once the chain started (or the app connected instantly). */
  const connect = async (app: AppEntry, scope: ConnectScope, options: ConnectOptions): Promise<boolean> => {
    if (busy) return false;
    if (!canStartConnect(shell, options.iosHandoffAvailable)) {
      setStatus({ text: NATIVE_CONNECT_UNAVAILABLE_COPY });
      return false;
    }
    setBusy(true);
    writePendingAppConnectScope(app.toolkit, scope);
    try {
      const started = await startAppConnections(options.toolkits ?? [app.toolkit], options.returnTo);
      if (app.connectKind === "none") {
        await options.onInstant();
        return true;
      }
      launchConnectChain(shell, started, setStatus);
      return true;
    } catch (error) {
      clearPendingAppConnectScope();
      toast.error(error instanceof Error ? error.message : `Could not connect ${app.name}`);
      return false;
    } finally {
      setBusy(false);
    }
  };

  return { busy, status, setStatus, connect };
}

/**
 * Leaves for a started chain the way the current shell allows: same-tab navigation, a
 * link plus confirmation code for a hand-off, the system browser from the desktop app, or
 * the phone app's "coming soon" — one rule for Composio apps and custom OAuth apps alike.
 */
function launchConnectChain(
  shell: ReturnType<typeof currentAppsShell>,
  started: StartedCustomMcpOAuth,
  setStatus: (status: ConnectStatus | null) => void,
): void {
  const code = started.confirmCode ? { code: started.confirmCode } : {};
  const launch = connectLaunchAction(shell, started.openExternally);
  if (launch === "native_unavailable") {
    setStatus({ text: NATIVE_CONNECT_UNAVAILABLE_COPY });
  } else if (launch === "system_browser") {
    openInSystemBrowser(started.firstUrl);
    setStatus({ text: FINISH_IN_BROWSER, ...code });
  } else if (launch === "open_link") {
    setStatus({ text: FINISH_IN_BROWSER, ...code, url: started.firstUrl });
  } else {
    window.location.assign(started.firstUrl);
  }
}

/**
 * Whether the phone app can hand a sign-in to the system browser: the server says
 * so on the public catalog (`iosHandoffAvailable`); when the catalog cannot say,
 * the answer is no, and the person sees the "coming soon" copy instead of a dead chain.
 */
async function nativeHandoffAvailable(): Promise<boolean> {
  try {
    const catalog = await getAppsCatalog();
    return catalog.enabled ? catalog.iosHandoffAvailable : false;
  } catch {
    return false;
  }
}

/**
 * Signs the person in to a custom app that uses OAuth: starts the chain for its
 * installation and leaves for it like `useAppConnect`. The failure reaches the
 * caller (the sheet shows it in its own alert; a row toasts it).
 */
export function useCustomMcpSignIn() {
  const shell = useMemo(currentAppsShell, []);
  const [busy, setBusy] = useState(false);
  const [status, setStatus] = useState<ConnectStatus | null>(null);

  /**
   * Resolves true once the chain started; throws the server's refusal. The same
   * preflight as `useAppConnect`: a phone app without a system-browser hand-off is
   * told so before any request, so no queue is minted for a flow that cannot finish.
   */
  const signIn = async (
    app: { installationId: string | null; displayName: string },
    returnTo: string,
    options: { iosHandoffAvailable?: boolean } = {},
  ) => {
    if (busy) return false;
    if (!app.installationId) throw new Error(`${app.displayName} is not installed`);
    setBusy(true);
    try {
      const handoffAvailable =
        options.iosHandoffAvailable ?? (shell === "native" ? await nativeHandoffAvailable() : false);
      if (!canStartConnect(shell, handoffAvailable)) {
        setStatus({ text: NATIVE_CONNECT_UNAVAILABLE_COPY });
        return false;
      }
      const started = await startCustomMcpOAuth(app.installationId, returnTo);
      launchConnectChain(shell, started, setStatus);
      return true;
    } finally {
      setBusy(false);
    }
  };

  return { busy, status, setStatus, signIn };
}

/**
 * Phone: a full-width card under the top safe area, clear of the composer, bottom nav and home
 * indicator. Wider screens: the bottom-right corner, above the bottom safe area.
 */
export function ConnectStatusAlert({ status, onDismiss }: { status: ConnectStatus | null; onDismiss: () => void }) {
  if (!status) return null;
  return (
    <Alert className="fixed top-[calc(var(--app-inset-top)+0.75rem)] right-[calc(var(--app-inset-right)+1rem)] left-[calc(var(--app-inset-left)+1rem)] z-50 w-auto pr-10 sm:top-auto sm:bottom-[calc(var(--app-inset-bottom)+1rem)] sm:left-auto sm:w-full sm:max-w-sm">
      <Button
        type="button"
        variant="ghost"
        size="icon-sm"
        className="absolute top-2 right-2"
        aria-label="Dismiss"
        onClick={onDismiss}
      >
        <X />
      </Button>
      <AlertDescription className="space-y-2">
        <p>{status.text}</p>
        {status.code ? (
          <p>
            When asked, enter code <strong className="font-mono tracking-widest">{status.code}</strong>. Never share it.
          </p>
        ) : null}
        {status.url ? (
          <Button asChild size="sm">
            <a href={status.url} target="_blank" rel="noopener noreferrer">
              Continue sign-in
            </a>
          </Button>
        ) : null}
      </AlertDescription>
    </Alert>
  );
}
