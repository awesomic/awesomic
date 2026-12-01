import { useCallback, useEffect, useRef, useState } from "react";
import { toast } from "sonner";
import { type AppConnection, disconnectApp, listAppConnections, setAppConnectionEnabled } from "@/api/apps";
import { type GithubConnectionStatus, getGithubConnection, startGithubOAuth } from "@/api/github-connection";
import { type AppsShell, type FirstPartyConnectsVia, githubAppConnectionState } from "@/lib/apps-connect";
import { openExternalUrl } from "@/lib/desktop-external-links";
import { isDesktopApp, openUrlInDesktopSystemBrowser } from "@/lib/desktop-shell";
import { buildGithubConnectReturnPath } from "@/lib/github-connection-return";
import { PERSONAL_APP_CONNECTIONS_ENABLED } from "@/lib/hosted-surfaces";
import { isNativeShell } from "@/lib/runtime-platform";

/** Which surface the Apps page runs in — decides how the sign-in chain is opened. */
export function currentAppsShell(): AppsShell {
  if (isNativeShell()) return "native";
  if (isDesktopApp()) return "desktop";
  return "browser";
}

/**
 * Desktop app → default browser. `openExternalUrl` alone treats a same-origin
 * URL as internal and would open it in an app window, and the hand-off URL is
 * same-origin unless a separate connect origin is configured.
 */
export function openInSystemBrowser(url: string): void {
  const opening = openUrlInDesktopSystemBrowser(url);
  if (opening) {
    void opening.catch((error) => console.error("Failed to open app sign-in in the system browser", error));
    return;
  }
  openExternalUrl(url);
}

const APP_CONNECTIONS_CHANGED_EVENT = "somic:app-connections-changed";

/**
 * Tells every mounted `useAppConnections` to refetch: a connection made or changed in one view
 * (the composer's connect popup, a Pause button) must reach the others, such as an open details popup.
 */
export function notifyAppConnectionsChanged(): void {
  window.dispatchEvent(new Event(APP_CONNECTIONS_CHANGED_EVENT));
}

/** Pauses (`enabled=false`) or resumes a connection and tells the person; resolves true when it saved. */
export async function switchAppConnection(
  connection: Pick<AppConnection, "id" | "name">,
  enabled: boolean,
): Promise<boolean> {
  try {
    await setAppConnectionEnabled(connection.id, enabled);
    toast.success(enabled ? `${connection.name} resumed` : `${connection.name} paused — agents can't use it`);
    notifyAppConnectionsChanged();
    return true;
  } catch (error) {
    toast.error(error instanceof Error ? error.message : `Couldn't ${enabled ? "resume" : "pause"} ${connection.name}`);
    return false;
  }
}

/** Signs the person out of an app connection for good and tells them; resolves true when it was removed. */
export async function removeAppConnection(connection: Pick<AppConnection, "id" | "name">): Promise<boolean> {
  try {
    await disconnectApp(connection.id);
    toast.success(`${connection.name} removed`);
    notifyAppConnectionsChanged();
    return true;
  } catch (error) {
    toast.error(error instanceof Error ? error.message : `Couldn't remove ${connection.name}`);
    return false;
  }
}

interface AppConnectionsState {
  connections: AppConnection[];
  unfinished: { toolkit: string; name: string }[];
  loaded: boolean;
  error: string | null;
}

const INITIAL_CONNECTIONS: AppConnectionsState = { connections: [], unfinished: [], loaded: false, error: null };

/**
 * The person's connections, refetched whenever the page comes back into view:
 * in the desktop and phone apps the sign-in chain finishes in another browser,
 * and focus / visibility is the only signal that it may be done. An edition without
 * personal app connections never asks (`PERSONAL_APP_CONNECTIONS_ENABLED`).
 */
export function useAppConnections(enabled: boolean) {
  const [state, setState] = useState<AppConnectionsState>(INITIAL_CONNECTIONS);
  // Only the newest request may write: a slow response must not undo a later one.
  const sequence = useRef(0);

  const refresh = useCallback(async () => {
    const id = ++sequence.current;
    try {
      const result = await listAppConnections();
      if (id !== sequence.current) return;
      setState({ connections: result.connections, unfinished: result.unfinished, loaded: true, error: null });
    } catch (error) {
      if (id !== sequence.current) return;
      const message = error instanceof Error ? error.message : "Couldn't load your apps";
      setState((current) => ({ ...current, loaded: true, error: message }));
    }
  }, []);

  /** Local edit (optimistic pause / disconnect); supersedes any request still in flight. */
  const update = useCallback((change: (connections: AppConnection[]) => AppConnection[]) => {
    sequence.current += 1;
    setState((current) => ({ ...current, connections: change(current.connections) }));
  }, []);

  useEffect(() => {
    if (!enabled || !PERSONAL_APP_CONNECTIONS_ENABLED) return;
    void refresh();
    const refetch = () => void refresh();
    const onVisibility = () => {
      if (document.visibilityState === "visible") void refresh();
    };
    window.addEventListener("focus", refetch);
    window.addEventListener(APP_CONNECTIONS_CHANGED_EVENT, refetch);
    document.addEventListener("visibilitychange", onVisibility);
    return () => {
      window.removeEventListener("focus", refetch);
      window.removeEventListener(APP_CONNECTIONS_CHANGED_EVENT, refetch);
      document.removeEventListener("visibilitychange", onVisibility);
    };
  }, [enabled, refresh]);

  return { ...state, refresh, update };
}

/** Leaves for the sign-in of an app Awesomic connects itself; it comes back to this page. */
export function startFirstPartySignIn(via: FirstPartyConnectsVia): void {
  switch (via) {
    case "github_app":
      startGithubOAuth(buildGithubConnectReturnPath(window.location.pathname, window.location.search));
      return;
    default: {
      const unhandled: never = via;
      throw new Error(`No sign-in for ${String(unhandled)}`);
    }
  }
}

/**
 * The person's own GitHub connection (the instance's GitHub App), refetched like the app connections:
 * on focus, when the page comes back into view, and on `notifyAppConnectionsChanged`.
 * `status` stays null until loaded or when it cannot be read; `failed` says which.
 */
export function useGithubAppConnection(enabled: boolean) {
  const [status, setStatus] = useState<GithubConnectionStatus | null>(null);
  const [failed, setFailed] = useState(false);
  const sequence = useRef(0);

  const refresh = useCallback(async () => {
    const id = ++sequence.current;
    let readFailed = false;
    const next = await getGithubConnection().catch(() => {
      readFailed = true;
      return null;
    });
    if (id !== sequence.current) return;
    setStatus(next);
    setFailed(readFailed);
  }, []);

  useEffect(() => {
    if (!enabled) {
      // Not listening while off: drop the last status (and any reply in flight) so it cannot read as current later.
      sequence.current += 1;
      setStatus(null);
      setFailed(false);
      return;
    }
    void refresh();
    const refetch = () => void refresh();
    const onVisibility = () => {
      if (document.visibilityState === "visible") void refresh();
    };
    window.addEventListener("focus", refetch);
    window.addEventListener(APP_CONNECTIONS_CHANGED_EVENT, refetch);
    document.addEventListener("visibilitychange", onVisibility);
    return () => {
      window.removeEventListener("focus", refetch);
      window.removeEventListener(APP_CONNECTIONS_CHANGED_EVENT, refetch);
      document.removeEventListener("visibilitychange", onVisibility);
    };
  }, [enabled, refresh]);

  return { status, failed, state: githubAppConnectionState(status), refresh };
}
