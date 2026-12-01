import { ExternalLink } from "lucide-react";
import { type ReactElement, type ReactNode, useEffect, useState } from "react";
import { useLocation } from "react-router-dom";
import { toast } from "sonner";
import type { McpServer } from "@/api/mcp";
import { GithubIcon } from "@/components/icons";
import {
  Alert,
  AlertDescription,
  AlertTitle,
  Button,
  Drawer,
  DrawerClose,
  DrawerContent,
  DrawerDescription,
  DrawerFooter,
  DrawerHeader,
  DrawerTitle,
  DrawerTrigger,
  Skeleton,
} from "@/components/ui";
import { notifyAppConnectionsChanged } from "@/hooks/use-personal-apps";
import { buildGithubConnectReturnPath } from "@/lib/github-connection-return";
import { instanceUiDefaults } from "@/lib/instance-ui-defaults";
import { safeHttpsUrl } from "@/lib/safe-external-url";
import {
  disconnectGithub,
  type GithubConnectionStatus,
  getGithubConnection,
  startGithubOAuth,
} from "../../api/github-connection";

export type ConnectionLoad =
  | { status: "loading" }
  | { status: "error" }
  | { status: "ready"; connection: GithubConnectionStatus };

/**
 * Connect or disconnect the signed-in person's own GitHub through Awesomic's
 * GitHub App. Chats they start clone, push and open pull requests as them.
 * Connecting leaves for GitHub and comes back to this page, where
 * `useGithubConnectionReturn` reports the outcome.
 */
export function GithubConnectionControl(): ReactElement {
  const location = useLocation();
  const [load, setLoad] = useState<ConnectionLoad>({ status: "loading" });
  const [reloadKey, setReloadKey] = useState(0);
  const [busy, setBusy] = useState(false);

  // biome-ignore lint/correctness/useExhaustiveDependencies: reloadKey re-reads the connection after a disconnect.
  useEffect(() => {
    let cancelled = false;
    getGithubConnection()
      .then((connection) => {
        if (!cancelled) setLoad({ status: "ready", connection });
      })
      .catch(() => {
        if (!cancelled) setLoad({ status: "error" });
      });
    return () => {
      cancelled = true;
    };
  }, [reloadKey]);

  const connect = () => {
    startGithubOAuth(buildGithubConnectReturnPath(location.pathname, location.search));
  };

  const disconnect = async () => {
    if (busy) return;
    setBusy(true);
    try {
      await disconnectGithub();
      toast.success("GitHub disconnected");
      setReloadKey((key) => key + 1);
      // Explore's GitHub row and an open details popup still show it connected until they refetch.
      notifyAppConnectionsChanged();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Could not disconnect GitHub");
    } finally {
      setBusy(false);
    }
  };

  return <GithubConnectionView load={load} busy={busy} onConnect={connect} onDisconnect={disconnect} />;
}

function RecoveryActions({
  busy,
  showConnect,
  onConnect,
  onDisconnect,
}: {
  busy: boolean;
  showConnect: boolean;
  onConnect: () => void;
  onDisconnect: () => void;
}): ReactElement {
  return (
    <div className="flex flex-wrap items-center gap-2">
      {showConnect ? (
        <Button type="button" size="sm" onClick={onConnect}>
          <GithubIcon className="size-3.5" />
          Connect GitHub
        </Button>
      ) : null}
      <Button type="button" size="sm" variant="ghost" disabled={busy} onClick={onDisconnect}>
        Disconnect
      </Button>
    </div>
  );
}

/**
 * What the drawer shows for each connection state. When the connection cannot
 * be loaded, or its stored token no longer opens, the person can still start
 * over: Connect GitHub replaces it and Disconnect removes it.
 */
export function GithubConnectionView({
  load,
  busy,
  onConnect,
  onDisconnect,
}: {
  load: ConnectionLoad;
  busy: boolean;
  onConnect: () => void;
  onDisconnect: () => void;
}): ReactElement {
  if (load.status === "loading") return <Skeleton className="h-10 w-full" />;
  if (load.status === "error") {
    return (
      <div className="space-y-3">
        <Alert variant="destructive">
          <AlertDescription>Could not load your GitHub connection. Connect again or disconnect it.</AlertDescription>
        </Alert>
        <RecoveryActions busy={busy} showConnect onConnect={onConnect} onDisconnect={onDisconnect} />
      </div>
    );
  }

  const { connection, oauthAvailable, installUrl } = load.connection;
  if (connection?.status === "needs_reconnect") {
    return (
      <div className="space-y-3">
        <Alert variant="destructive">
          <AlertTitle>Reconnect GitHub</AlertTitle>
          <AlertDescription>
            Your connection as @{connection.githubLogin} can no longer be used. Chats run without GitHub until you
            connect again.
          </AlertDescription>
        </Alert>
        <RecoveryActions busy={busy} showConnect={oauthAvailable} onConnect={onConnect} onDisconnect={onDisconnect} />
      </div>
    );
  }
  if (connection) {
    const repositoriesUrl = safeHttpsUrl(installUrl);
    return (
      <div className="space-y-3">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <p className="text-sm text-foreground">
            Connected as <span className="font-medium">@{connection.githubLogin}</span>
          </p>
          <div className="flex flex-wrap items-center gap-2">
            {repositoriesUrl ? (
              <Button asChild size="sm" variant="outline">
                <a href={repositoriesUrl} target="_blank" rel="noreferrer">
                  <ExternalLink className="size-3.5" />
                  Choose repositories
                </a>
              </Button>
            ) : null}
            <Button type="button" size="sm" variant="ghost" disabled={busy} onClick={onDisconnect}>
              Disconnect
            </Button>
          </div>
        </div>
        {repositoriesUrl ? (
          <p className="text-xs text-muted-foreground">
            The agent reaches private repositories only where {instanceUiDefaults.githubAppName} is installed.
          </p>
        ) : null}
      </div>
    );
  }
  if (!oauthAvailable) {
    return <p className="text-sm text-muted-foreground">GitHub sign-in isn't set up on this server yet.</p>;
  }
  return (
    <div className="space-y-2">
      <Button type="button" size="sm" onClick={onConnect}>
        <GithubIcon className="size-3.5" />
        Connect GitHub
      </Button>
      <p className="text-xs text-muted-foreground">
        You'll approve Awesomic on GitHub. The agent then pushes and opens pull requests as you.
      </p>
    </div>
  );
}

/** The Apps → GitHub drawer: only the signed-in person's own GitHub. */
export function GithubPersonalSheet({
  tool,
  open,
  onOpenChange,
  trigger,
}: {
  tool: McpServer;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  trigger?: ReactNode;
}): ReactElement {
  return (
    <Drawer direction="right" open={open} onOpenChange={onOpenChange}>
      {trigger ? <DrawerTrigger asChild>{trigger}</DrawerTrigger> : null}
      <DrawerContent className="data-[vaul-drawer-direction=right]:sm:max-w-xl">
        <DrawerHeader>
          <DrawerTitle className="text-base! font-semibold! leading-7!">{tool.displayName}</DrawerTitle>
          <DrawerDescription className="text-xs!">
            The agent clones, pushes and opens pull requests as you in chats you start. Only your chats use your GitHub.
          </DrawerDescription>
        </DrawerHeader>
        <div className="flex-1 overflow-y-auto px-4 pt-6 pb-4">
          <GithubConnectionControl />
        </div>
        <DrawerFooter>
          <DrawerClose asChild>
            <Button variant="outline" className="w-full">
              Close
            </Button>
          </DrawerClose>
        </DrawerFooter>
      </DrawerContent>
    </Drawer>
  );
}
