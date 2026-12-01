import type { LucideIcon } from "lucide-react";
import {
  ChevronLeft,
  ExternalLink,
  Link2,
  LogIn,
  Pencil,
  Puzzle,
  RefreshCw,
  ShieldAlert,
  Sparkles,
  Trash2,
  Users,
  Wrench,
} from "lucide-react";
import { useCallback, useEffect, useMemo, useState } from "react";
import { Link, useLocation, useNavigate, useParams, useSearchParams } from "react-router-dom";
import { toast } from "sonner";
import type { McpServer } from "@/api/mcp";
import { deleteMcpServer, getMcpServer, updateMcpServer } from "@/api/mcp";
import { AddCustomAppSheet, canManageCustomApp } from "@/components/agent-tools/AddCustomAppSheet";
import { AgentToolLogo } from "@/components/agent-tools/AgentToolLogo";
import { AgentToolCategoryBadge, AgentToolSourceBadges } from "@/components/agent-tools/AgentToolSourceBadges";
import { ConnectionHealthBadge } from "@/components/agent-tools/ConnectionHealthBadge";
import { InstallAgentToolSheet } from "@/components/agent-tools/InstallAgentToolSheet";
import { ToolActivityList } from "@/components/agent-tools/ToolActivityList";
import { ToolPermissionMatrix } from "@/components/agent-tools/ToolPermissionMatrix";
import { ConnectStatusAlert, useCustomMcpSignIn } from "@/components/connect/use-app-connect";
import { Button, ConfirmDialog, Skeleton, ToggleGroup, ToggleGroupItem } from "@/components/ui";
import { useGithubConnectionReturn } from "@/hooks/use-github-connection-return";
import {
  customAppRemovalDescription,
  isSupportedAgentToolOAuthSlug,
  requiresAgentToolOAuthConnector,
} from "@/lib/agent-tool-setup";
import { buildAgentToolsPath } from "@/lib/agent-tools-routes";
import { APPS_RETURN_PATH } from "@/lib/apps-connect";
import { isContextualSource } from "@/lib/contextual-back";
import { customAppNeedsSignIn, customAppToolCountLabel } from "@/lib/explore-team-apps";
import { figmaConnectedIdentity } from "@/lib/figma-tool-identity";
import { safeHttpsUrl } from "@/lib/safe-external-url";
import { formatStudioDocumentTitle } from "@/lib/studio-document-title";
import { useAuthStore } from "@/stores/auth-store";
import { useTabsStore } from "@/stores/tabs-store";

type TabKey = "overview" | "permissions" | "activity" | "advanced";

export function McpToolDetailBody({
  toolKey: toolKeyOverride,
  embedded = false,
  onBack,
}: {
  toolKey?: string;
  embedded?: boolean;
  onBack?: () => void;
} = {}) {
  const navigate = useNavigate();
  const { toolKey: routeToolKey } = useParams();
  const toolKey = toolKeyOverride ?? routeToolKey;
  const [searchParams] = useSearchParams();
  const projectId = searchParams.get("project");
  const taskId = searchParams.get("task");
  const fromParam = searchParams.get("from");
  const from = isContextualSource(fromParam) ? fromParam : null;
  const [tool, setTool] = useState<McpServer | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [activeTab, setActiveTab] = useState<TabKey>("overview");
  const [sheetOpen, setSheetOpen] = useState(false);
  // Back from GitHub: reopen the drawer so the fresh connection shows.
  useGithubConnectionReturn(useCallback(() => setSheetOpen(true), []));
  const [refreshing, setRefreshing] = useState(false);
  const [removeOpen, setRemoveOpen] = useState(false);
  const [removing, setRemoving] = useState(false);
  const user = useAuthStore((state) => state.user);
  const customSignIn = useCustomMcpSignIn();
  /** The person's own sign-in to a custom OAuth app; the chain returns to Apps, where the strip confirms it. */
  const signInToCustomApp = async (app: McpServer) => {
    try {
      await customSignIn.signIn(app, APPS_RETURN_PATH);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : `Could not start signing in to ${app.displayName}`);
    }
  };

  const load = useCallback(async () => {
    if (!toolKey) return;
    setLoading(true);
    setError(null);
    try {
      const result = await getMcpServer(toolKey);
      setTool(result.server);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to load App");
    } finally {
      setLoading(false);
    }
  }, [toolKey]);

  useEffect(() => {
    void load();
  }, [load]);

  // The URL only carries the slug; once the app loads, its display name is the better tab title.
  const displayName = tool?.displayName;
  const location = useLocation();
  useEffect(() => {
    if (!displayName) return;
    document.title = formatStudioDocumentTitle(`App: ${displayName}`);
    // Rename only the tab showing this route, never a split pane's neighbor.
    const path = `${location.pathname}${location.search}`;
    const { tabs, activeTabId, syncRouteTab } = useTabsStore.getState();
    if (tabs.find((tab) => tab.id === activeTabId)?.path === path) {
      syncRouteTab({ kind: "preview", path, title: displayName });
    }
  }, [displayName, location.pathname, location.search]);

  const toolsHref = buildAgentToolsPath({ projectId, taskId, from });
  const safeSourceUrl = useMemo(() => safeHttpsUrl(tool?.sourceUrl), [tool?.sourceUrl]);
  const toolUsesSupportedOAuth = tool ? isSupportedAgentToolOAuthSlug(tool.slug) : false;
  const toolNeedsUnsupportedOAuth = tool
    ? !toolUsesSupportedOAuth && requiresAgentToolOAuthConnector(tool.secretSchema)
    : false;
  const connectedIdentity = tool?.slug === "figma" ? figmaConnectedIdentity(tool.installationSettings) : null;
  const canManageCustom = tool ? canManageCustomApp(tool, user) : false;

  const refreshCustomTool = async () => {
    if (!tool || !canManageCustom || refreshing) return;
    setRefreshing(true);
    try {
      const result = await updateMcpServer(tool.id);
      setTool(result.server);
      toast.success(customAppToolCountLabel(result.server.toolManifest.length, result.listedToolCount));
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Could not refresh tools");
    } finally {
      setRefreshing(false);
    }
  };

  const removeCustomTool = async () => {
    if (!tool || !canManageCustom || removing) return;
    setRemoving(true);
    try {
      await deleteMcpServer(tool.id);
      toast.success(`${tool.displayName} removed`);
      navigate(toolsHref);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Could not remove app");
      setRemoving(false);
    }
  };

  return (
    <main
      className={
        embedded
          ? "style-mira bg-background"
          : "style-mira h-app-screen overflow-y-auto bg-background pl-[max(1.5rem,var(--app-inset-left))] pr-[max(1.5rem,var(--app-inset-right))] pt-[max(14px,var(--app-inset-top))] pb-[max(2.5rem,var(--app-inset-bottom))] sm:pl-[max(2.5rem,var(--app-inset-left))] sm:pr-[max(2.5rem,var(--app-inset-right))]"
      }
    >
      {loading ? (
        <div className="space-y-5">
          <Skeleton className="h-12 rounded-lg" />
          <Skeleton className="h-96 rounded-lg" />
        </div>
      ) : error || !tool ? (
        <div className="rounded-lg border border-destructive/30 bg-destructive/10 px-4 py-3 text-sm text-destructive">
          {error ?? "App not found"}
        </div>
      ) : (
        <div className="w-full max-w-7xl">
          <header className="mb-3 flex flex-wrap items-center justify-between gap-3">
            <div className="flex min-w-0 flex-wrap items-center gap-3">
              <div className="flex min-w-0 items-center gap-1.5">
                {onBack ? (
                  <Button
                    variant="ghost"
                    size="icon-sm"
                    aria-label="Back to apps"
                    className="-ml-1 shrink-0"
                    onClick={onBack}
                  >
                    <ChevronLeft className="size-4" />
                  </Button>
                ) : (
                  <Button asChild variant="ghost" size="icon-sm" aria-label="Back to apps" className="-ml-1 shrink-0">
                    <Link to={toolsHref}>
                      <ChevronLeft className="size-4" />
                    </Link>
                  </Button>
                )}
                <AgentToolLogo tool={tool} size="sm" />
                <h2 className="truncate font-heading text-base font-semibold leading-7 text-foreground">
                  {tool.displayName}
                </h2>
              </div>
              <div className="flex flex-wrap items-center gap-1.5">
                <AgentToolCategoryBadge tool={tool} />
                <AgentToolSourceBadges tool={tool} user={user} />
                <ConnectionHealthBadge tool={tool} />
              </div>
            </div>

            <div className="flex flex-wrap gap-2">
              {customAppNeedsSignIn(tool) && (
                // Anyone the app reaches signs in for themselves; Edit/Remove stay with whoever manages it.
                <Button
                  className="gap-1.5 font-normal!"
                  disabled={customSignIn.busy}
                  onClick={() => void signInToCustomApp(tool)}
                >
                  <LogIn className="size-3.5" />
                  {customSignIn.busy ? "Connecting…" : "Sign in"}
                </Button>
              )}
              {canManageCustom && (
                <>
                  <AddCustomAppSheet
                    tool={tool}
                    onSaved={setTool}
                    trigger={
                      <Button variant="outline" className="gap-1.5 font-normal!">
                        <Pencil className="size-3.5" />
                        Edit
                      </Button>
                    }
                  />
                  <Button
                    variant="outline"
                    className="gap-1.5 font-normal!"
                    disabled={refreshing}
                    onClick={() => void refreshCustomTool()}
                  >
                    <RefreshCw className="size-3.5" />
                    {refreshing ? "Refreshing…" : "Refresh tools"}
                  </Button>
                  <Button
                    variant="outline"
                    className="gap-1.5 font-normal! text-destructive"
                    disabled={removing}
                    onClick={() => setRemoveOpen(true)}
                  >
                    <Trash2 className="size-3.5" />
                    Remove
                  </Button>
                </>
              )}
              {tool.sourceKind === "system" ? (
                <Button variant="outline" className="gap-1.5 font-normal!" disabled>
                  <Puzzle className="size-3.5" />
                  Built in
                </Button>
              ) : (
                <InstallAgentToolSheet
                  tool={tool}
                  projectId={projectId}
                  taskId={taskId}
                  onToolChange={setTool}
                  open={sheetOpen}
                  onOpenChange={setSheetOpen}
                  trigger={
                    <Button className="gap-1.5 font-normal!">
                      <Puzzle className="size-3.5" />
                      {toolUsesSupportedOAuth && !tool.connected
                        ? `Connect ${tool.displayName}`
                        : toolNeedsUnsupportedOAuth && !tool.connected
                          ? "OAuth required"
                          : tool.installed
                            ? "Configure"
                            : tool.validationStatus === "passed"
                              ? "Add app"
                              : "Reviewing"}
                    </Button>
                  }
                />
              )}
              {safeSourceUrl && (
                <Button asChild variant="outline" className="gap-1.5 font-normal!">
                  <a href={safeSourceUrl} target="_blank" rel="noreferrer">
                    <ExternalLink className="size-3.5" />
                    Source
                  </a>
                </Button>
              )}
            </div>
          </header>

          <p className="mb-6 text-xs text-muted-foreground">{tool.description}</p>

          {tool.validationStatus !== "passed" && (
            <div className="mb-6 rounded-md border border-warning/30 bg-warning/10 px-3 py-2 text-xs text-warning">
              <span className="inline-flex items-center gap-2">
                <ShieldAlert className="size-3.5" />
                This app is visible in the library but is not approved for runtime use yet.
              </span>
            </div>
          )}

          <section className="mb-6 grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
            <StatCard icon={Wrench} label="Tools" value={tool.toolManifest.length} />
            <StatCard icon={Sparkles} label="Active installs" value={tool.activeInstalls} />
            <StatCard icon={Users} label="Total installs" value={tool.totalInstalls} />
            {/* `totalCalls` counts the turns this app was resolved onto, not tool invocations:
                `agent/mcp-bindings.ts` increments it once per binding attached to a turn. The
                label says what the number measures. Real per-call counts belong to a separate
                change that records an invocation and its outcome at the execution boundary. */}
            <StatCard icon={Link2} label="Turns enabled" value={tool.totalCalls} />
          </section>

          <section className="mb-4">
            <ToggleGroup
              type="single"
              value={activeTab}
              onValueChange={(value) => value && setActiveTab(value as TabKey)}
              variant="outline"
              spacing={0}
              aria-label="Detail sections"
            >
              <ToggleGroupItem value="overview">Overview</ToggleGroupItem>
              <ToggleGroupItem value="permissions" className="border-l-0!">
                Permissions
              </ToggleGroupItem>
              <ToggleGroupItem value="activity" className="border-l-0!">
                Activity
              </ToggleGroupItem>
              <ToggleGroupItem value="advanced" className="border-l-0!">
                Advanced
              </ToggleGroupItem>
            </ToggleGroup>
          </section>

          {activeTab === "overview" && (
            <div className="grid gap-4 md:grid-cols-2">
              <div className="rounded-lg border border-border bg-background p-5">
                <h3 className="mb-4 text-xs font-medium uppercase tracking-wide text-muted-foreground">Connection</h3>
                <dl className="grid gap-4">
                  <MetaItem label="Status" value={tool.installationStatus ?? "not installed"} />
                  {connectedIdentity && <MetaItem label="Connected as" value={connectedIdentity} />}
                  <MetaItem label="Health" value={tool.healthStatus} />
                  <MetaItem
                    label="Last checked"
                    value={tool.lastCheckedAt ? new Date(tool.lastCheckedAt).toLocaleString() : "never"}
                  />
                  {tool.lastErrorMessage && <MetaItem label="Last error" value={tool.lastErrorMessage} />}
                </dl>
              </div>
              <div className="rounded-lg border border-border bg-background p-5">
                <h3 className="mb-4 text-xs font-medium uppercase tracking-wide text-muted-foreground">Availability</h3>
                <dl className="grid gap-4 md:grid-cols-2">
                  <MetaItem label="Installed" value={tool.installed ? "yes" : "no"} />
                  <MetaItem label="Connected" value={tool.connected ? "yes" : "no"} />
                  <MetaItem label="Active installs" value={String(tool.activeInstalls)} />
                  <MetaItem label="Validation" value={tool.validationStatus ?? "unknown"} />
                </dl>
              </div>
            </div>
          )}

          {activeTab === "permissions" && (
            <ToolPermissionMatrix tools={tool.toolManifest} teamPrivate={tool.sourceKind === "team_private"} />
          )}

          {activeTab === "activity" && <ToolActivityList />}

          {activeTab === "advanced" && (
            <div className="rounded-lg border border-border bg-background p-5">
              <dl className="grid gap-4 md:grid-cols-2">
                <MetaItem label="Slug" value={tool.slug} />
                <MetaItem label="Transport" value={tool.transportKind ?? "none"} />
                <MetaItem label="Endpoint" value={tool.endpointUrl ?? "none"} />
                <MetaItem label="Protocol" value={tool.protocolVersion ?? "unknown"} />
                <MetaItem label="Version" value={tool.versionLabel ?? "none"} />
                <MetaItem label="Digest" value={tool.contentDigest ?? "none"} />
              </dl>
            </div>
          )}

          <ConfirmDialog
            open={removeOpen}
            onOpenChange={setRemoveOpen}
            title={`Remove ${tool.displayName}?`}
            description={customAppRemovalDescription(tool.displayName, tool.scopeType)}
            confirmLabel="Remove app"
            cancelLabel="Keep app"
            destructive
            onConfirm={() => void removeCustomTool()}
          />
        </div>
      )}
      <ConnectStatusAlert status={customSignIn.status} onDismiss={() => customSignIn.setStatus(null)} />
    </main>
  );
}

function MetaItem({ label, value }: { label: string; value: string }) {
  return (
    <div>
      <dt className="text-xs font-medium uppercase tracking-wide text-muted-foreground">{label}</dt>
      <dd className="mt-1 break-words text-sm text-foreground">{value}</dd>
    </div>
  );
}

function StatCard({ icon: Icon, label, value }: { icon: LucideIcon; label: string; value: number }) {
  return (
    <div className="rounded-lg border border-border bg-background px-4 py-3">
      <div className="flex items-center gap-2 text-xs text-muted-foreground">
        <Icon className="size-4" aria-hidden />
        {label}
      </div>
      <div className="mt-2 text-xl font-semibold text-foreground tabular-nums">{value}</div>
    </div>
  );
}
