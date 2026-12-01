import { Check } from "lucide-react";
import { useEffect, useMemo, useState } from "react";
import { Link, useSearchParams } from "react-router-dom";
import { toast } from "sonner";
import { type AppConnection, type AppEntry, type EnabledAppsCatalog, getAppsCatalog } from "@/api/apps";
import { listMcpServers, type McpServer } from "@/api/mcp";
import {
  AddCustomAppSheet,
  canAddCustomApps,
  canUseTeamCustomAppScope,
} from "@/components/agent-tools/AddCustomAppSheet";
import { AppLogo } from "@/components/apps/AppLogo";
import { AppsTrustLine } from "@/components/apps/AppsTrustLine";
import { AppTrustBadge } from "@/components/apps/AppTrustBadge";
import { ConnectResultStrip } from "@/components/apps/ConnectResultStrip";
import { connectSheetCopy } from "@/components/apps/connect-sheet-copy";
import { UnfinishedConnectPrompt } from "@/components/apps/UnfinishedConnectPrompt";
import { ConnectDialog } from "@/components/connect/ConnectDialog";
import type { ConnectScope } from "@/components/connect/ScopeSplitButton";
import { ConnectStatusAlert, useAppConnect, useCustomMcpSignIn } from "@/components/connect/use-app-connect";
import { Badge, Button, Skeleton } from "@/components/ui";
import { useEditableProjectPicker } from "@/hooks/use-editable-projects";
import { useGithubConnectionReturn } from "@/hooks/use-github-connection-return";
import {
  currentAppsShell,
  startFirstPartySignIn,
  switchAppConnection,
  useAppConnections,
  useGithubAppConnection,
} from "@/hooks/use-personal-apps";
import { mcpServerLogoUrl } from "@/lib/agent-tool-logos";
import {
  APPS_RETURN_PATH,
  type AppConnectionState,
  type ConnectResult,
  confirmConnectResult,
  connectedAppEntries,
  connectResultAppName,
  firstPartyAppStates,
  mcpAppStates,
  parseConnectResult,
  pickAppConnection,
  presetSelection,
  withConnectionEnabled,
} from "@/lib/apps-connect";
import { readCustomAppLink, stripCustomAppLink } from "@/lib/custom-app-link";
import { mcpAppAttachment, mcpChipRef, queueExploreAttachment } from "@/lib/explore-cards";
import {
  type CustomAppUser,
  customAppScopeBadgeLabel,
  customAppScopeLabel,
  exploreTeamApps,
} from "@/lib/explore-team-apps";
import { exploreAppDetailHref } from "@/lib/explore-url-state";
import { TABLET_TOUCH_BUTTON } from "@/lib/tablet-touch";
import { useAuthStore } from "@/stores/auth-store";
import { AppsSection, AskForAppButton, PresetCard } from "./ExploreAppsParts";
import { ExploreEmpty } from "./ExploreEmpty";
import { ExploreRow } from "./ExploreRow";
import { useCatalogSearchPages } from "./use-catalog-search-pages";

const SKELETON_KEYS = ["app-1", "app-2", "app-3", "app-4", "app-5", "app-6"];

interface AppsLoad {
  catalog: EnabledAppsCatalog | null;
  team: McpServer[];
  /** Every MCP app the team can see, unfiltered: our apps' state must not follow a search or category. */
  servers: McpServer[];
  loading: boolean;
  error: string | null;
}

/** Replaces the app's description, so the row stays one line wide on a phone. */
const STATE_DESCRIPTION: Record<Exclude<AppConnectionState, "connected">, string> = {
  paused: "Paused",
  reconnect: "Sign-in expired",
};
const STATE_ACTION: Record<AppConnectionState, string> = {
  connected: "Pause",
  paused: "Resume",
  reconnect: "Reconnect",
};

interface AppEntryRowProps {
  app: AppEntry;
  state: AppConnectionState | null;
  /** The team's own copy of an Awesomic MCP app (`connectsVia: "mcp"`); absent signed out. */
  server?: McpServer | undefined;
  verified?: boolean;
  /** Pause / Resume / Reconnect for a row in Connected; absent in All apps. */
  onStateAction?: () => void;
  busy?: boolean;
}

function AppEntryRow({ app, state, server, verified = false, onStateAction, busy = false }: AppEntryRowProps) {
  const [searchParams] = useSearchParams();
  const connected = state === "connected";
  const verifiedBadge = <AppTrustBadge trust="verified" label="Verified" />;
  const previewHref = exploreAppDetailHref(app.toolkit, searchParams);
  // Awesomic's MCP apps show the logo Studio ships, not the partner logo route's.
  const logoUrl =
    app.connectsVia === "mcp" ? mcpServerLogoUrl(server ?? { slug: app.toolkit, displayName: app.name }) : app.logoUrl;
  const queue = () => {
    if (app.connectsVia !== "mcp") {
      queueExploreAttachment({
        kind: "app",
        ref: app.toolkit,
        title: app.name,
        preview: { kind: "logo", url: app.logoUrl, poster: null },
        meta: { connected: app.connectKind === "none" || connected, appKind: "composio" },
      });
      return;
    }
    const ready = server ? mcpAppAttachment(server) : null;
    const preview = { kind: "logo" as const, url: logoUrl, poster: null };
    // Not added yet: the chip waits, and its Connect opens this app's page, where it is added.
    queueExploreAttachment(
      ready
        ? { ...ready, title: app.name, preview, meta: { ...ready.meta, href: previewHref } }
        : {
            kind: "app",
            ref: mcpChipRef(app.toolkit),
            title: app.name,
            preview,
            meta: { connected: false, appKind: "mcp", installationId: null, href: previewHref },
          },
    );
  };
  return (
    <ExploreRow
      title={app.name}
      description={state && state !== "connected" ? STATE_DESCRIPTION[state] : app.description}
      // AppLogo resolves the API path itself; resolving here too made `/api/api/…` and every row fell back to initials.
      media={<AppLogo name={app.name} logoUrl={logoUrl} size="md" />}
      useLabel="Add to message"
      onUse={queue}
      previewHref={previewHref}
      leadingBadge={
        // In Connected the row action needs the badge's room on a phone; All apps keeps the badge.
        verified && onStateAction ? (
          <span className="phone:hidden">{verifiedBadge}</span>
        ) : verified ? (
          verifiedBadge
        ) : undefined
      }
      trailingAction={
        state && onStateAction ? (
          <Button
            type="button"
            variant={state === "connected" ? "ghost" : "outline"}
            size="sm"
            className={TABLET_TOUCH_BUTTON}
            disabled={busy}
            onClick={onStateAction}
            aria-label={`${STATE_ACTION[state]} ${app.name}`}
          >
            {STATE_ACTION[state]}
          </Button>
        ) : undefined
      }
    />
  );
}

interface McpRowProps {
  app: McpServer;
  user: CustomAppUser;
  /** Starts the person's own sign-in to a custom OAuth app; absent for rows that never need one. */
  onSignIn?: (app: McpServer) => void;
  busy?: boolean;
}

/** The trailing slot of a custom app that signs in with OAuth: what this person can do with it. */
function customAppSignInAction(app: McpServer, onSignIn: McpRowProps["onSignIn"], busy: boolean) {
  switch (app.userOauth?.state) {
    case "needs_sign_in":
      return onSignIn ? (
        <Button
          type="button"
          variant="outline"
          size="sm"
          className={TABLET_TOUCH_BUTTON}
          disabled={busy}
          onClick={() => onSignIn(app)}
          aria-label={`Sign in to ${app.displayName}`}
        >
          Sign in
        </Button>
      ) : undefined;
    case "signed_in":
      return (
        <Badge variant="outline" size="sm">
          Signed in
        </Badge>
      );
    case "unavailable":
      return <span className="text-xs text-muted-foreground">Not available for your account</span>;
    default:
      return undefined;
  }
}

function McpRow({ app, user, onSignIn, busy = false }: McpRowProps) {
  const [searchParams] = useSearchParams();
  const scopeBadgeLabel = customAppScopeBadgeLabel(app, user);
  // On a phone the full badge squeezes the name to a few letters; the section already says "Custom apps".
  const phoneScopeLabel = customAppScopeLabel(app) ?? scopeBadgeLabel;
  const signInAction = customAppSignInAction(app, onSignIn, busy);
  return (
    <ExploreRow
      title={app.displayName}
      description={app.description}
      media={<AppLogo name={app.displayName} logoUrl={mcpServerLogoUrl(app)} size="md" />}
      useLabel="Add to message"
      onUse={() => {
        const attachment = mcpAppAttachment(app);
        if (attachment) queueExploreAttachment(attachment);
        else toast.error(`${app.displayName} isn't connected yet`);
      }}
      previewHref={exploreAppDetailHref(app.slug, searchParams)}
      leadingBadge={
        scopeBadgeLabel ? (
          // On a phone the sign-in action needs the badge's room, or the name shrinks to a few letters.
          <Badge variant="outline" size="sm" className={signInAction ? "phone:hidden" : undefined}>
            <span className="phone:hidden">{scopeBadgeLabel}</span>
            <span className="hidden phone:inline">{phoneScopeLabel}</span>
          </Badge>
        ) : undefined
      }
      trailingAction={signInAction}
    />
  );
}

export function ExploreApps({
  query = "",
  onCategoriesChange,
}: {
  query?: string;
  /** The catalog's app categories, for Explore's category bar (which owns the `category` filter). */
  onCategoriesChange?: (categories: readonly string[]) => void;
}) {
  const [searchParams, setSearchParams] = useSearchParams();
  const user = useAuthStore((state) => state.user);
  const category = searchParams.get("category");
  const projectId = searchParams.get("project");
  /** An agent-suggested app (`?add_url=…`): the Add-app sheet opens prefilled; closing it drops the params. */
  // Keyed on the link's own three params, so an unrelated query change never re-opens the sheet.
  const addUrl = searchParams.get("add_url");
  const addName = searchParams.get("add_name");
  const addReturnTo = searchParams.get("return_to");
  const customAppLink = useMemo(
    () =>
      readCustomAppLink(
        new URLSearchParams({
          ...(addUrl !== null ? { add_url: addUrl } : {}),
          ...(addName !== null ? { add_name: addName } : {}),
          ...(addReturnTo !== null ? { return_to: addReturnTo } : {}),
        }),
      ),
    [addUrl, addName, addReturnTo],
  );
  const [attempt, setAttempt] = useState(0);
  const [load, setLoad] = useState<AppsLoad>({
    catalog: null,
    team: [],
    servers: [],
    loading: true,
    error: null,
  });
  const connections = useAppConnections(Boolean(user));
  const github = useGithubAppConnection(Boolean(user));
  useGithubConnectionReturn(github.refresh);
  const shell = useMemo(currentAppsShell, []);
  const [dialogApp, setDialogApp] = useState<AppEntry | null>(null);
  const [dialogToolkits, setDialogToolkits] = useState<string[]>([]);
  const [dialogOpen, setDialogOpen] = useState(false);
  const { busy: connecting, status, setStatus, connect } = useAppConnect();
  const customSignIn = useCustomMcpSignIn();
  /** A custom OAuth app's Sign in: the chain returns here, where the result strip confirms it. */
  const signInToCustomApp = async (app: McpServer) => {
    try {
      await customSignIn.signIn(app, APPS_RETURN_PATH, {
        iosHandoffAvailable: load.catalog?.iosHandoffAvailable ?? false,
      });
    } catch (error) {
      toast.error(error instanceof Error ? error.message : `Could not start signing in to ${app.displayName}`);
    }
  };
  const [dismissedPending, setDismissedPending] = useState(false);
  const [result, setResult] = useState<ConnectResult | null>(null);
  const { projects } = useEditableProjectPicker(dialogOpen);

  useEffect(() => {
    void attempt;
    let cancelled = false;
    setLoad((current) => ({ ...current, loading: true, error: null }));
    Promise.all([
      getAppsCatalog({ q: query, category }),
      user ? listMcpServers({ q: query, ...(category ? { category } : {}) }) : Promise.resolve({ servers: [] }),
      // The MCP rows carry their own categories and descriptions, not the curated ones.
      user && (query || category) ? listMcpServers({}) : Promise.resolve(null),
    ]).then(
      ([catalog, team, all]) => {
        if (cancelled) return;
        setLoad({
          catalog: catalog.enabled ? catalog : null,
          team: team.servers,
          servers: all?.servers ?? team.servers,
          loading: false,
          error: null,
        });
      },
      (error: unknown) => {
        if (!cancelled)
          setLoad({
            catalog: null,
            team: [],
            servers: [],
            loading: false,
            error: error instanceof Error ? error.message : "Unknown error",
          });
      },
    );
    return () => {
      cancelled = true;
    };
  }, [attempt, category, query, user]);

  const pages = useCatalogSearchPages(load.catalog, query, category);
  const apps = pages.apps;
  const verified = load.catalog?.verified ?? [];
  // Unfiltered like `verified`: Connected must not lose GitHub under another category or search.
  const firstPartyApps = load.catalog?.firstParty ?? [];
  const preset = load.catalog?.presets?.[0] ?? null;
  const teamApps = useMemo(
    () =>
      exploreTeamApps(
        load.team,
        new Set(firstPartyApps.filter((app) => app.connectsVia === "mcp").map((app) => app.toolkit)),
      ),
    [firstPartyApps, load.team],
  );
  const teamServers = useMemo(() => new Map(load.servers.map((server) => [server.slug, server])), [load.servers]);
  const clearSearch = () =>
    setSearchParams((params) => {
      const next = new URLSearchParams(params);
      next.delete("q");
      return next;
    });
  const appStates = useMemo(() => {
    const states = new Map<string, { connection: AppConnection; state: AppConnectionState }>();
    for (const toolkit of new Set(connections.connections.map((connection) => connection.toolkit))) {
      const picked = pickAppConnection(connections.connections, toolkit);
      if (picked) states.set(toolkit, picked);
    }
    return states;
  }, [connections.connections]);
  /** Signed in, paused or not: a preset skips these instead of asking for a second sign-in. */
  const signedInToolkits = useMemo(
    () => new Set([...appStates].filter(([, { state }]) => state !== "reconnect").map(([toolkit]) => toolkit)),
    [appStates],
  );
  const firstParty = useMemo(
    () =>
      new Map([
        ...firstPartyAppStates(firstPartyApps, { github_app: github.state }),
        ...mcpAppStates(firstPartyApps, load.servers),
      ]),
    [firstPartyApps, github.state, load.servers],
  );
  /** A first-party app's own state wins over any Composio connection of its toolkit. */
  const stateOf = (toolkit: string): AppConnectionState | null =>
    firstParty.has(toolkit) ? (firstParty.get(toolkit) ?? null) : (appStates.get(toolkit)?.state ?? null);
  const connectedApps = useMemo(
    () => connectedAppEntries(connections.connections, [...verified, ...firstPartyApps, ...apps], query, firstParty),
    [apps, connections.connections, firstParty, firstPartyApps, query, verified],
  );
  // Empty only when no section matched: a search that finds a connected or team app isn't a miss.
  const nothingMatched =
    apps.length === 0 &&
    (!user || (connectedApps.length === 0 && teamApps.team.length === 0 && teamApps.custom.length === 0));
  const [switching, setSwitching] = useState<string | null>(null);
  const runStateAction = async (app: AppEntry) => {
    if (app.connectsVia === "github_app") {
      startFirstPartySignIn(app.connectsVia);
      return;
    }
    const picked = appStates.get(app.toolkit);
    if (!picked) return;
    if (picked.state === "reconnect") {
      openConnect(app);
      return;
    }
    const { id, enabled } = picked.connection;
    setSwitching(app.toolkit);
    // Flip first so the row never shows the old action; a saved switch then refetches via its event.
    connections.update((rows) => withConnectionEnabled(rows, id, !enabled));
    try {
      if (!(await switchAppConnection(picked.connection, !enabled))) {
        connections.update((rows) => withConnectionEnabled(rows, id, enabled));
      }
    } finally {
      setSwitching(null);
    }
  };
  const categories = load.catalog?.categories;
  useEffect(() => {
    // Keep the last known list while a reload is in flight, so the bar's chips don't flicker away.
    if (categories) onCategoriesChange?.(categories);
  }, [categories, onCategoriesChange]);
  // Toolkit slugs for Composio apps; a custom app comes back as `done=<installation-id>`.
  const names = useMemo(
    () =>
      new Map<string, string>([
        ...apps.map((app): [string, string] => [app.toolkit, app.name]),
        ...load.team.flatMap((app): [string, string][] =>
          app.installationId ? [[app.installationId, app.displayName]] : [],
        ),
      ]),
    [apps, load.team],
  );
  const openConnect = (app: AppEntry, toolkits = [app.toolkit]) => {
    setDialogApp(app);
    setDialogToolkits(toolkits);
    setDialogOpen(true);
  };
  const startConnect = async (scope: ConnectScope) => {
    if (!dialogApp) return;
    const started = await connect(dialogApp, scope, {
      toolkits: dialogToolkits,
      returnTo: APPS_RETURN_PATH,
      iosHandoffAvailable: load.catalog?.iosHandoffAvailable ?? false,
      onInstant: connections.refresh,
    });
    if (started) setDialogOpen(false);
  };
  useEffect(() => {
    if (!connections.loaded) return;
    const parsed = parseConnectResult(searchParams);
    setResult(parsed ? confirmConnectResult(parsed, connections.connections, load.team) : null);
  }, [connections.connections, connections.loaded, load.team, searchParams]);

  return (
    <div className="space-y-5">
      <AppsTrustLine />
      {result ? (
        <ConnectResultStrip
          result={result}
          nameOf={(toolkit) => connectResultAppName(toolkit, names)}
          retryable={result.failed}
          busy={connecting || customSignIn.busy}
          onRetry={(toolkits) => {
            const custom = load.team.find((item) => item.installationId === toolkits[0]);
            if (custom) {
              void signInToCustomApp(custom);
              return;
            }
            const app = apps.find((item) => item.toolkit === toolkits[0]);
            if (app) openConnect(app, toolkits);
          }}
          onDismiss={() => {
            setResult(null);
            setSearchParams(
              (params) => {
                const next = new URLSearchParams(params);
                next.delete("done");
                next.delete("failed");
                next.delete("reason");
                return next;
              },
              { replace: true },
            );
          }}
        />
      ) : null}
      {!dismissedPending && connections.unfinished.length > 0 ? (
        <UnfinishedConnectPrompt
          unfinished={connections.unfinished}
          busy={connecting}
          onContinue={(toolkits) => {
            const app = apps.find((item) => item.toolkit === toolkits[0]);
            if (app) openConnect(app, toolkits);
          }}
          onDismiss={() => setDismissedPending(true)}
        />
      ) : null}
      <div className="flex flex-wrap items-center justify-between gap-2">
        <Button asChild variant="link" className="h-auto whitespace-normal px-0 text-left">
          <Link to="/settings/agent#connect">Use Awesomic from VS Code, Claude or Cursor</Link>
        </Button>
        {canAddCustomApps(user) ? (
          <AddCustomAppSheet
            projectId={projectId}
            canUseTeamScope={canUseTeamCustomAppScope(user)}
            prefill={customAppLink}
            onPrefillConsumed={() => setSearchParams((params) => stripCustomAppLink(params), { replace: true })}
            onSaved={(saved) =>
              setLoad((current) => ({
                ...current,
                team: current.team.some((item) => item.id === saved.id)
                  ? current.team.map((item) => (item.id === saved.id ? saved : item))
                  : [saved, ...current.team],
              }))
            }
            trigger={
              <Button variant="outline" size="sm" className={TABLET_TOUCH_BUTTON}>
                Add your own
              </Button>
            }
          />
        ) : null}
      </div>
      {load.loading ? (
        <div role="status" aria-label="Loading apps" className="grid gap-2 lg:grid-cols-2">
          {SKELETON_KEYS.map((key) => (
            <Skeleton key={key} className="h-16 rounded-lg" />
          ))}
        </div>
      ) : load.error ? (
        <ExploreEmpty
          title="Couldn't load apps"
          description={load.error}
          action={{ label: "Retry", onClick: () => setAttempt((value) => value + 1) }}
        />
      ) : (
        <div className="space-y-6">
          {user && connectedApps.length > 0 ? (
            <AppsSection
              id="explore-connected-apps"
              title={
                <>
                  <Check className="size-4" />
                  Connected
                </>
              }
            >
              {connectedApps.map((app) => {
                const state = stateOf(app.toolkit);
                // Only a partner connection pauses; GitHub's own connection offers Reconnect, an MCP app nothing.
                const actionable =
                  app.connectsVia === "partner" || (app.connectsVia === "github_app" && state === "reconnect");
                return (
                  <AppEntryRow
                    key={app.toolkit}
                    app={app}
                    state={state}
                    server={teamServers.get(app.toolkit)}
                    verified={verified.some((item) => item.toolkit === app.toolkit)}
                    {...(actionable ? { onStateAction: () => void runStateAction(app) } : {})}
                    busy={switching === app.toolkit || connecting}
                  />
                );
              })}
            </AppsSection>
          ) : null}
          {user && teamApps.team.length > 0 ? (
            <AppsSection id="explore-team-apps" title="Your team">
              {teamApps.team.map((app) => (
                <McpRow key={app.id} app={app} user={user} />
              ))}
            </AppsSection>
          ) : null}
          {user && teamApps.custom.length > 0 ? (
            <AppsSection id="explore-custom-apps" title="Custom apps">
              {teamApps.custom.map((app) => (
                <McpRow
                  key={app.id}
                  app={app}
                  user={user}
                  onSignIn={(target) => void signInToCustomApp(target)}
                  busy={customSignIn.busy}
                />
              ))}
            </AppsSection>
          ) : null}
          <section aria-labelledby="explore-all-apps" className="space-y-2">
            <h3 id="explore-all-apps" className="text-sm font-semibold">
              Apps
            </h3>
            {!query.trim() && preset?.toolkits.some((toolkit) => !signedInToolkits.has(toolkit)) ? (
              <PresetCard
                name={preset.name}
                description={preset.description}
                onConnect={() => {
                  // The dialog's app is the first one still to connect: the pending scope and sign-in follow it.
                  const toolkits = presetSelection(preset.toolkits, signedInToolkits);
                  const first = verified.find((app) => app.toolkit === toolkits[0]);
                  if (first) openConnect(first, toolkits);
                }}
              />
            ) : null}
            {!load.catalog ? (
              // A server without the app catalog still lists the team's own and custom apps above.
              <ExploreEmpty
                title="Couldn't load apps"
                description="Apps are not available on this server"
                action={{ label: "Retry", onClick: () => setAttempt((value) => value + 1) }}
              />
            ) : apps.length > 0 ? (
              <ul className="grid grid-cols-1 gap-2 lg:grid-cols-2">
                {apps.map((app) => (
                  <AppEntryRow
                    key={app.toolkit}
                    app={app}
                    state={stateOf(app.toolkit)}
                    server={teamServers.get(app.toolkit)}
                    verified={verified.some((item) => item.toolkit === app.toolkit)}
                  />
                ))}
              </ul>
            ) : nothingMatched ? (
              <ExploreEmpty
                title={query ? `No apps match “${query}”` : "No apps available"}
                {...(query ? { action: { label: "Clear search", onClick: clearSearch } } : {})}
              />
            ) : null}
            {pages.canLoadMore ? (
              <Button
                type="button"
                variant="outline"
                size="sm"
                className={TABLET_TOUCH_BUTTON}
                disabled={pages.loadingMore}
                onClick={() => void pages.loadMore()}
              >
                Load more
              </Button>
            ) : null}
            {query && nothingMatched && user && load.catalog ? <AskForAppButton query={query} /> : null}
          </section>
        </div>
      )}
      <ConnectDialog
        target={dialogApp ? { kind: "app", app: dialogApp } : null}
        open={dialogOpen}
        onOpenChange={setDialogOpen}
        projects={projects}
        busy={connecting}
        allowTeam={Boolean(user?.teamId)}
        teamReason="Join a team to add this for the whole team"
        {...(dialogApp
          ? { appCopy: connectSheetCopy(dialogApp, shell, load.catalog?.connectionPriceNote ?? null, true) }
          : {})}
        onAdd={(scope) => void startConnect(scope)}
      />
      <ConnectStatusAlert status={status} onDismiss={() => setStatus(null)} />
      <ConnectStatusAlert status={customSignIn.status} onDismiss={() => customSignIn.setStatus(null)} />
    </div>
  );
}
