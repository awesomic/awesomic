import { cva } from "class-variance-authority";
import { Plus } from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Link } from "react-router-dom";
import { toast } from "sonner";
import { type ConnectEntry, listConnectGrants, listConnectKeys, revokeConnectEntry } from "@/api/connect-agents";
import { AddCustomAppSheet, canUseTeamCustomAppScope } from "@/components/agent-tools/AddCustomAppSheet";
import { DocsLink } from "@/components/docs/DocsLink";
import {
  Alert,
  AlertDescription,
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
  Button,
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
  Tabs,
  TabsContent,
  TabsList,
  TabsTrigger,
} from "@/components/ui";
import { HOSTING_COPY } from "@/lib/credits-name";
import { customAppNeedsSignIn } from "@/lib/explore-team-apps";
import { isNativeShell } from "@/lib/runtime-platform";
import { useAuthStore } from "@/stores/auth-store";
import { CONNECT_CLIENTS, type ConnectClient, IOS_CONNECT_CLIENTS } from "./connect-agent-guides";
import { ClientPanel } from "./connect-agents/ClientPanel";
import { ConnectedList, connectionDate, connectionDetail } from "./connect-agents/ConnectedList";
import { ClientLogo } from "./connect-agents/client-logo";
import { PersonalKeyDialog } from "./connect-agents/PersonalKeyDialog";

const DATE_FORMAT = new Intl.DateTimeFormat(undefined, { dateStyle: "medium" });
const CLIENT_TAB_VALUES: Record<ConnectClient, string> = {
  Claude: "claude",
  ChatGPT: "chatgpt",
  "Claude Code": "claude-code",
  Cursor: "cursor",
  Codex: "codex",
  "Any MCP client": "any-mcp-client",
};
const CLIENT_HINTS: Record<ConnectClient, string> = {
  Claude: "Sign in with your browser",
  ChatGPT: "Sign in with your browser",
  "Claude Code": "One command",
  Cursor: "Sign in with your browser",
  Codex: "One command",
  "Any MCP client": "Any MCP-compatible app",
};
const clientPickerListStyles = cva("grid w-full grid-cols-2 gap-2 bg-transparent sm:grid-cols-3 phone:items-stretch");
const clientPickerTileStyles = cva(
  "h-auto min-h-16 w-full flex-col items-start justify-start gap-2 rounded-lg border bg-background p-3 text-left shadow-none hover:bg-muted/50 focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 data-[state=active]:border-primary data-[state=active]:bg-muted/50 data-[state=active]:ring-1 data-[state=active]:ring-primary sm:flex-row sm:items-center sm:gap-3",
);
const nameOf = (entry: ConnectEntry) => entry.label;
export function ConnectAgentsSection() {
  const user = useAuthStore((state) => state.user);
  const native = isNativeShell();
  const clients = native ? IOS_CONNECT_CLIENTS : CONNECT_CLIENTS;
  const [entries, setEntries] = useState<ConnectEntry[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [tab, setTab] = useState<ConnectClient>("Claude");
  const [keyClient, setKeyClient] = useState<ConnectClient | null>(null);
  const [disconnecting, setDisconnecting] = useState<ConnectEntry | null>(null);
  const [revokeBusy, setRevokeBusy] = useState(false);
  const requestId = useRef(0);
  const initialLoad = useRef(true);
  const headingRef = useRef<HTMLDivElement>(null);
  const triggerRef = useRef<HTMLElement | null>(null);
  const refresh = useCallback(async (explicit = false) => {
    const id = ++requestId.current;
    setError(null);
    if (explicit) setLoading(true);
    try {
      const [grants, keys] = await Promise.all([listConnectGrants(), listConnectKeys()]);
      if (id !== requestId.current) return;
      setEntries([...grants.grants, ...keys.keys].sort((a, b) => b.createdAt.localeCompare(a.createdAt)));
    } catch (cause) {
      if (id === requestId.current && (explicit || initialLoad.current))
        setError(cause instanceof Error ? cause.message : "Could not load connected agents.");
    } finally {
      if (id === requestId.current) setLoading(false);
      initialLoad.current = false;
    }
  }, []);
  useEffect(() => {
    void refresh(true);
  }, [refresh]);
  useEffect(() => {
    const schedule = () => void refresh();
    window.addEventListener("focus", schedule);
    return () => window.removeEventListener("focus", schedule);
  }, [refresh]);
  const mcpUrl = useMemo(() => `${window.location.origin}/mcp`, []);
  const openKey = (client: ConnectClient) => {
    triggerRef.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    setKeyClient(client);
  };
  const closeKey = () => {
    setKeyClient(null);
    window.requestAnimationFrame(() => triggerRef.current?.focus());
  };
  const disconnect = async () => {
    const entry = disconnecting;
    if (!entry || revokeBusy) return;
    const index = entries.findIndex((item) => item.id === entry.id);
    setRevokeBusy(true);
    // Any list load started before or during the revoke may still contain this row; ignore it.
    requestId.current += 1;
    try {
      await revokeConnectEntry(entry);
      requestId.current += 1;
      setEntries((current) => current.filter((item) => item.id !== entry.id));
      setDisconnecting(null);
      const name = nameOf(entry);
      toast.success(
        entry.kind === "personal_key"
          ? `${name} key revoked. Anything using it stops working now.`
          : `${name} disconnected. It may still show as connected in ${name} until you open it.`,
      );
      window.requestAnimationFrame(() => {
        const actions = [...document.querySelectorAll<HTMLElement>("[data-connect-entry-action]")];
        (actions[index] ?? headingRef.current)?.focus();
      });
    } catch (cause) {
      toast.error(cause instanceof Error ? cause.message : "Could not disconnect this client.");
    } finally {
      setRevokeBusy(false);
    }
  };
  return (
    <section id="connect" className="mb-8 space-y-6 scroll-mt-4">
      <div>
        <h2 className="font-heading text-xl font-semibold">Connect agents</h2>
        <p className="text-sm text-muted-foreground">
          Use Studio from VS Code and your AI tools through its MCP API, or give Studio’s agent your tools.
        </p>
        <DocsLink topic="apps-and-tools" className="mt-1">
          How the MCP API works
        </DocsLink>
      </div>
      <Card>
        <CardHeader>
          <CardTitle ref={headingRef} tabIndex={-1} className="outline-none">
            Use Studio from your AI tools
          </CardTitle>
          <CardDescription>{HOSTING_COPY.connectAgentsIntro}</CardDescription>
        </CardHeader>
        <CardContent className="space-y-6">
          {error ? (
            <Alert variant="destructive">
              <AlertDescription className="flex flex-wrap items-center justify-between gap-2">
                <span>{error}</span>
                <Button type="button" size="sm" variant="outline" onClick={() => void refresh(true)}>
                  Try again
                </Button>
              </AlertDescription>
            </Alert>
          ) : (
            <ConnectedList entries={entries} loading={loading} onDisconnect={setDisconnecting} />
          )}
          <Tabs
            value={CLIENT_TAB_VALUES[tab]}
            onValueChange={(value) => {
              const client = clients.find((item) => CLIENT_TAB_VALUES[item] === value);
              if (client) setTab(client);
            }}
          >
            <TabsList variant="line" className={clientPickerListStyles()}>
              {clients.map((client) => (
                <TabsTrigger
                  key={client}
                  value={CLIENT_TAB_VALUES[client]}
                  aria-label={client}
                  className={clientPickerTileStyles()}
                >
                  <span className="flex size-10 shrink-0 items-center justify-center rounded-md border bg-background">
                    <ClientLogo client={client} />
                  </span>
                  {/* Two tiles to a phone row leave the hint too little width for one line. */}
                  <span className="min-w-0 phone:max-w-full phone:whitespace-normal">
                    <span className="block font-medium text-foreground">{client}</span>
                    <span aria-hidden="true" className="block text-xs font-normal text-muted-foreground">
                      {CLIENT_HINTS[client]}
                    </span>
                  </span>
                </TabsTrigger>
              ))}
            </TabsList>
            {clients.map((client) => (
              <TabsContent key={client} value={CLIENT_TAB_VALUES[client]}>
                <ClientPanel client={client} mcpUrl={mcpUrl} native={native} onCreateKey={openKey} />
              </TabsContent>
            ))}
          </Tabs>
        </CardContent>
      </Card>
      <Card>
        <CardHeader>
          <CardTitle>Give Studio’s agent your tools</CardTitle>
          <CardDescription>
            Have an MCP server from a vendor or your own? Add it and Studio’s agent can use it in chats.
          </CardDescription>
        </CardHeader>
        <CardContent className="flex flex-wrap items-center justify-between gap-3">
          <AddCustomAppSheet
            trigger={
              <Button type="button" variant="outline">
                <Plus aria-hidden className="size-4" />
                Add your own MCP server
              </Button>
            }
            canUseTeamScope={canUseTeamCustomAppScope(user)}
            onSaved={(tool) =>
              toast.success(
                customAppNeedsSignIn(tool)
                  ? `${tool.displayName} added — sign in to use it.`
                  : `Added ${tool.displayName}. Manage it in Apps.`,
              )
            }
          />
          <Link className="text-sm font-medium underline underline-offset-4" to="/apps">
            Manage apps
          </Link>
        </CardContent>
      </Card>
      <PersonalKeyDialog client={keyClient} onClose={closeKey} onCreated={() => refresh(true)} />
      <AlertDialog
        open={disconnecting !== null}
        onOpenChange={(open) => {
          if (!open && !revokeBusy) setDisconnecting(null);
        }}
      >
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>
              {disconnecting?.kind === "personal_key" ? "Revoke" : "Disconnect"}{" "}
              {disconnecting ? nameOf(disconnecting) : "connection"}?
            </AlertDialogTitle>
            <AlertDialogDescription>
              {disconnecting ? (
                <>
                  Connected {connectionDate(disconnecting.createdAt)} ·{" "}
                  {disconnecting.lastUsedAt
                    ? `Last used ${DATE_FORMAT.format(new Date(disconnecting.lastUsedAt))}`
                    : "Not used yet"}
                  {connectionDetail(disconnecting) ? ` · ${connectionDetail(disconnecting)}` : ""}.{" "}
                  {disconnecting.kind === "personal_key"
                    ? "Anything using this key stops immediately. This cannot be undone."
                    : "It will lose access right away. Chats it already started will keep running."}
                </>
              ) : null}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel disabled={revokeBusy}>Cancel</AlertDialogCancel>
            <AlertDialogAction
              disabled={revokeBusy}
              variant="destructive"
              onClick={(event) => {
                event.preventDefault();
                void disconnect();
              }}
            >
              {revokeBusy
                ? disconnecting?.kind === "personal_key"
                  ? "Revoking…"
                  : "Disconnecting…"
                : disconnecting?.kind === "personal_key"
                  ? "Revoke key"
                  : "Disconnect"}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </section>
  );
}
