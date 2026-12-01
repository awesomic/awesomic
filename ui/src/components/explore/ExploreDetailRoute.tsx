import { useEffect, useState } from "react";
import { useLocation, useNavigate, useSearchParams } from "react-router-dom";
import { toast } from "sonner";
import { type AppEntry, getAppsCatalog } from "@/api/apps";
import { getMcpServer, type McpServer } from "@/api/mcp";
import { getSkill, getSkillFiles, type Skill } from "@/api/skills";
import { GithubConnectionControl } from "@/components/agent-tools/GithubPersonalConnection";
import { InstallAgentToolSheet } from "@/components/agent-tools/InstallAgentToolSheet";
import { McpToolDetailBody } from "@/components/agent-tools/McpToolDetailBody";
import { AgentDetailBody } from "@/components/explore/detail/AgentDetailBody";
import { AppDetailBody } from "@/components/explore/detail/AppDetailBody";
import { ExploreDetailDialog } from "@/components/explore/detail/ExploreDetailDialog";
import { PromptDetailBody } from "@/components/explore/detail/PromptDetailBody";
import { TrendDetailBody } from "@/components/gallery/TrendDetailBody";
import { requestExploreConnection } from "@/components/prompt/use-explore-attachments";
import { SkillDetailView } from "@/components/skills/SkillDetailView";
import { Button, Skeleton } from "@/components/ui";
import { useGithubConnectionReturn } from "@/hooks/use-github-connection-return";
import {
  removeAppConnection,
  startFirstPartySignIn,
  switchAppConnection,
  useAppConnections,
  useGithubAppConnection,
} from "@/hooks/use-personal-apps";
import { mcpServerLogoUrl } from "@/lib/agent-tool-logos";
import { pickAppConnection, withConnectionEnabled } from "@/lib/apps-connect";
import { mcpAppReady, mcpChipRef } from "@/lib/explore-cards";
import { exploreAppDetailHref } from "@/lib/explore-url-state";
import { stashShareReturn } from "@/lib/share-return-intent";
import { useAuthStore } from "@/stores/auth-store";
import { useComposerAttachmentStore } from "@/stores/composer-attachment-store";

const DETAIL_TYPES = ["p", "skills", "prompts", "apps", "agents"] as const;
type DetailType = (typeof DETAIL_TYPES)[number];

/** `/explore/<type>/<key>` → the item the popup shows; anything else renders no popup. */
export function parseExploreDetailPath(pathname: string): { type: DetailType; key: string } | null {
  const match = pathname.match(/^\/explore\/([a-z]+)\/([^/]+)\/?$/);
  if (!match) return null;
  const type = DETAIL_TYPES.find((candidate) => candidate === match[1]);
  if (!type) return null;
  try {
    return { type, key: decodeURIComponent(match[2] ?? "") };
  } catch {
    return null;
  }
}

function Loading() {
  return <Skeleton className="h-[60dvh] w-full rounded-xl" />;
}

function Missing({ what }: { what: string }) {
  return <p className="py-12 text-center text-sm text-muted-foreground">This {what} isn't available.</p>;
}

/**
 * A skill read carries no file contents, so the prompt text comes from the version's files.
 * A failed files read still shows the prompt, just without its text.
 */
export async function loadExplorePrompt(
  promptKey: string,
  api: { getSkill: typeof getSkill; getSkillFiles: typeof getSkillFiles } = { getSkill, getSkillFiles },
): Promise<Skill | null> {
  const skill = await api.getSkill(promptKey);
  if (skill?.kind !== "prompt") return null;
  const files = await api.getSkillFiles(skill.slug, skill.latestVersionId).then(
    (result) => result.files,
    () => [],
  );
  return { ...skill, files };
}

function PromptDetail({ promptKey }: { promptKey: string }) {
  const [prompt, setPrompt] = useState<Skill | null | undefined>(undefined);
  useEffect(() => {
    let active = true;
    setPrompt(undefined);
    loadExplorePrompt(promptKey)
      .then((skill) => active && setPrompt(skill))
      .catch(() => active && setPrompt(null));
    return () => {
      active = false;
    };
  }, [promptKey]);
  if (prompt === undefined) return <Loading />;
  if (!prompt) return <Missing what="prompt" />;
  return <PromptDetailBody prompt={prompt} />;
}

/**
 * A catalog app Awesomic connects itself (GitHub through its own GitHub App): the same page, with
 * its own sign-in and controls instead of a Composio connection.
 */
function FirstPartyAppDetail({ app }: { app: AppEntry & { connectsVia: "github_app" } }) {
  const user = useAuthStore((state) => state.user);
  const github = useGithubAppConnection(Boolean(user));
  useGithubConnectionReturn(github.refresh);
  const login = github.status?.connection?.githubLogin;
  return (
    <AppDetailBody
      app={{
        ...app,
        connected: github.state === "connected",
        connectionLabel: login ? `@${login}` : null,
        // Personal only: chats this person starts use their own GitHub.
        addedFor: github.state === "connected" ? "You" : null,
        state: github.state,
      }}
      onConnect={() => startFirstPartySignIn(app.connectsVia)}
      {...(github.state ? { manage: <GithubConnectionControl /> } : {})}
    />
  );
}

/**
 * One of Awesomic's own MCP apps (Browser, Video Studio, …): the same page as every app, with the
 * team's copy of it deciding Use in message, and Studio's own add / connect drawer for Add and Manage.
 */
/** A chip queued for this app before its record was known, or before it was added, follows the record. */
function syncMcpChip(slug: string, server: McpServer): void {
  useComposerAttachmentStore
    .getState()
    .updateExplore("app", mcpChipRef(slug), { connected: mcpAppReady(server), installationId: server.installationId });
}

function McpAppDetail({ app }: { app: AppEntry & { connectsVia: "mcp" } }) {
  const user = useAuthStore((state) => state.user);
  const location = useLocation();
  const navigate = useNavigate();
  const [searchParams] = useSearchParams();
  const [server, setServer] = useState<McpServer | null | undefined>(undefined);
  const [sheetOpen, setSheetOpen] = useState(false);
  useEffect(() => {
    if (!user) return;
    let active = true;
    getMcpServer(app.toolkit)
      .then((result) => {
        if (!active) return;
        setServer(result.server);
        syncMcpChip(app.toolkit, result.server);
      })
      .catch(() => active && setServer(null));
    return () => {
      active = false;
    };
  }, [app.toolkit, user]);
  const logoUrl = mcpServerLogoUrl(server ?? { slug: app.toolkit, displayName: app.name });
  // Built in is a fact of the app's own record; nothing else (signed out, still loading) claims it.
  const system = server?.sourceKind === "system";
  const ready = server ? mcpAppReady(server) : false;
  const preview = { kind: "logo" as const, url: logoUrl, poster: null };
  const href = exploreAppDetailHref(app.toolkit, searchParams);
  const attachment = {
    kind: "app" as const,
    ref: mcpChipRef(app.toolkit),
    title: app.name,
    preview,
    meta: { connected: ready, appKind: "mcp" as const, installationId: server?.installationId ?? null, href },
  };
  const changed = (next: McpServer) => {
    setServer(next);
    syncMcpChip(app.toolkit, next);
  };
  const add = () => {
    if (!user) {
      stashShareReturn(`${location.pathname}${location.search}`);
      navigate("/login");
    } else if (server) setSheetOpen(true);
    else toast.error(`Couldn't load ${app.name}. Try again.`);
  };
  return (
    <AppDetailBody
      app={{
        ...app,
        logoUrl,
        connected: ready,
        connectionLabel: system ? "Built in" : ready ? "Connected" : null,
        addedFor: system ? "Everyone" : server?.installed ? "Your team" : null,
        state: ready ? "connected" : null,
      }}
      attachment={attachment}
      // Signed in, the app's own record decides; until it lands nothing is offered.
      busy={Boolean(user) && server === undefined}
      // A system app has nothing to add or manage.
      {...(system ? {} : { onConnect: add })}
      manage={
        server && !system ? (
          <InstallAgentToolSheet
            tool={server}
            projectId={searchParams.get("project")}
            taskId={searchParams.get("task")}
            onToolChange={changed}
            open={sheetOpen}
            onOpenChange={setSheetOpen}
            trigger={ready ? <Button variant="outline">Manage</Button> : undefined}
          />
        ) : undefined
      }
    />
  );
}

/** Composio toolkits and custom MCP apps share `/explore/apps/<key>`; the catalog decides which one it is. */
function AppDetail({ appKey }: { appKey: string }) {
  const user = useAuthStore((state) => state.user);
  const connections = useAppConnections(Boolean(user));
  const [app, setApp] = useState<AppEntry | null | undefined>(undefined);
  const [resuming, setResuming] = useState(false);
  const [removing, setRemoving] = useState(false);
  useEffect(() => {
    let active = true;
    setApp(undefined);
    getAppsCatalog({ q: appKey })
      .then((catalog) => {
        const all = catalog.enabled ? [...catalog.verified, ...catalog.firstParty, ...catalog.apps] : [];
        if (active) setApp(all.find((entry) => entry.toolkit === appKey) ?? null);
      })
      .catch(() => active && setApp(null));
    return () => {
      active = false;
    };
  }, [appKey]);
  if (app === undefined) return <Loading />;
  if (!app) return <McpToolDetailBody toolKey={appKey} embedded />;
  if (app.connectsVia === "github_app") return <FirstPartyAppDetail app={{ ...app, connectsVia: app.connectsVia }} />;
  if (app.connectsVia === "mcp") return <McpAppDetail app={{ ...app, connectsVia: app.connectsVia }} />;
  const picked = pickAppConnection(connections.connections, app.toolkit);
  const connection = picked?.state === "connected" ? picked.connection : null;
  return (
    <AppDetailBody
      app={{
        ...app,
        connected: Boolean(connection),
        connectionLabel: connection ? (connection.accountLabel ?? "Connected") : null,
        state: picked?.state ?? null,
      }}
      busy={resuming || removing}
      // Any sign-in can be removed here, paused or expired ones included: that is the fresh start a broken app needs.
      {...(picked
        ? {
            onRemove: async () => {
              const removed = picked.connection;
              setRemoving(true);
              // Drop it first so the page never offers a revoked sign-in again; a failed remove puts it back.
              connections.update((rows) => rows.filter((row) => row.id !== removed.id));
              try {
                if (!(await removeAppConnection(removed))) connections.update((rows) => [...rows, removed]);
              } finally {
                setRemoving(false);
              }
            },
          }
        : {})}
      onResume={async () => {
        if (!picked) return;
        const { id } = picked.connection;
        setResuming(true);
        // Flip first so Resume never lingers; a saved switch then refetches via its event.
        connections.update((rows) => withConnectionEnabled(rows, id, true));
        try {
          if (!(await switchAppConnection(picked.connection, true))) {
            connections.update((rows) => withConnectionEnabled(rows, id, false));
          }
        } finally {
          setResuming(false);
        }
      }}
      onConnect={() =>
        requestExploreConnection({
          kind: "app",
          ref: app.toolkit,
          title: app.name,
          preview: { kind: "logo", url: app.logoUrl, poster: null },
          meta: { appKind: "composio", connected: Boolean(connection) },
        })
      }
    />
  );
}

const TITLES: Record<DetailType, string> = {
  p: "Made with Awesomic",
  skills: "Skill",
  prompts: "Prompt",
  apps: "App",
  agents: "Agent",
};

export function ExploreDetailRoute() {
  const location = useLocation();
  const detail = parseExploreDetailPath(location.pathname);
  if (!detail) return null;
  const { type, key } = detail;
  return (
    <ExploreDetailDialog title={TITLES[type]}>
      {type === "p" ? <TrendDetailBody itemId={key} embedded /> : null}
      {type === "skills" ? (
        <SkillDetailView slug={key} projectId={null} taskId={null} taskName={null} backFrom={null} embed />
      ) : null}
      {type === "prompts" ? <PromptDetail promptKey={key} /> : null}
      {type === "apps" ? <AppDetail appKey={key} /> : null}
      {type === "agents" ? <AgentDetailBody modelId={key} /> : null}
    </ExploreDetailDialog>
  );
}
