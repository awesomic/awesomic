import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useLocation, useNavigate } from "react-router-dom";
import { toast } from "sonner";
import { type AppConnection, type AppEntry, getAppsCatalog, listAppConnections, setAppScope } from "@/api/apps";
import { getSkill, type Skill } from "@/api/skills";
import { EXPLORE_CONNECT_REQUEST_EVENT } from "@/components/prompt/use-explore-attachments";
import { useEditableProjectPicker } from "@/hooks/use-editable-projects";
import { useGithubConnectionReturn } from "@/hooks/use-github-connection-return";
import { notifyAppConnectionsChanged, startFirstPartySignIn, useGithubAppConnection } from "@/hooks/use-personal-apps";
import { connectReturnNotice } from "@/lib/apps-connect";
import { clearPendingAppConnectScope, readPendingAppConnectScope } from "@/lib/connect-return-to";
import { useAuthStore } from "@/stores/auth-store";
import { type ComposerExploreAttachment, useComposerAttachmentStore } from "@/stores/composer-attachment-store";
import { useProjectStore } from "@/stores/project-store";
import { ConnectDialog, SkillConnectDialog } from "./ConnectDialog";
import { ConnectStatusAlert, useAppConnect } from "./use-app-connect";

function eventAttachment(event: Event): ComposerExploreAttachment | null {
  if (!(event instanceof CustomEvent) || !event.detail || typeof event.detail !== "object") return null;
  const value = event.detail as Partial<ComposerExploreAttachment>;
  return (value.kind === "app" || value.kind === "skill") && typeof value.ref === "string"
    ? (value as ComposerExploreAttachment)
    : null;
}

export function ComposerConnectDialogHost() {
  const location = useLocation();
  const navigate = useNavigate();
  const user = useAuthStore((state) => state.user);
  const projectId = useProjectStore((state) => state.activeProjectId);
  const { busy: connecting, status, setStatus, connect } = useAppConnect();
  const applying = useRef(false);
  const [open, setOpen] = useState(false);
  const [loading, setLoading] = useState(false);
  const [app, setApp] = useState<AppEntry | null>(null);
  const [skill, setSkill] = useState<Skill | null>(null);
  const [skillOpen, setSkillOpen] = useState(false);
  const projects = useEditableProjectPicker(open);
  const [iosHandoffAvailable, setIosHandoffAvailable] = useState(true);
  const explore = useComposerAttachmentStore((state) => state.explore);
  /** Catalog app chips still waiting for a sign-in, by toolkit; only these need GitHub's state. */
  const waitingRefs = useMemo(
    () =>
      explore
        .filter((entry) => entry.kind === "app" && entry.meta.appKind === "composio" && entry.meta.connected === false)
        .map((entry) => entry.ref)
        .sort()
        .join(","),
    [explore],
  );
  const github = useGithubAppConnection(Boolean(user) && waitingRefs.length > 0);
  // Back from GitHub on whatever page this composer sits on: say how it went, once.
  useGithubConnectionReturn(github.refresh);

  // Back from GitHub: a waiting chip for an app GitHub's own connection backs can now be sent.
  useEffect(() => {
    if (github.state !== "connected" || !waitingRefs) return;
    let active = true;
    void getAppsCatalog({})
      .then((catalog) => {
        if (!active || !catalog.enabled) return;
        const waiting = new Set(waitingRefs.split(","));
        for (const app of catalog.firstParty) {
          if (app.connectsVia === "github_app" && waiting.has(app.toolkit)) {
            useComposerAttachmentStore.getState().updateExplore("app", app.toolkit, { connected: true });
          }
        }
      })
      .catch(() => {});
    return () => {
      active = false;
    };
  }, [github.state, waitingRefs]);

  const settlePending = useCallback(
    async (connections?: AppConnection[]) => {
      const pending = readPendingAppConnectScope();
      if (!pending || applying.current) return;
      const available = connections ?? (await listAppConnections()).connections;
      const connection = available.find((item) => item.toolkit === pending.toolkit && item.status === "active");
      if (!connection) return;
      applying.current = true;
      try {
        if (pending.scope.type === "team") {
          if (!user?.teamId) throw new Error("Join a team before adding this app for the whole team");
          await setAppScope({ toolkit: pending.toolkit, scopeType: "team", scopeId: user.teamId });
        } else if (pending.scope.type === "project") {
          await setAppScope({ toolkit: pending.toolkit, scopeType: "project", scopeId: pending.scope.id });
        }
        clearPendingAppConnectScope();
        useComposerAttachmentStore
          .getState()
          .updateExplore("app", pending.toolkit, { connected: true, installationId: connection.id });
        setOpen(false);
        toast.success(`${connection.name} is ready`);
        // An open details popup or Apps list still shows "Not connected" until it refetches.
        notifyAppConnectionsChanged();
      } finally {
        applying.current = false;
      }
    },
    [user?.teamId],
  );

  useEffect(() => {
    const retry = () => {
      void settlePending().catch((error: unknown) => {
        toast.error(error instanceof Error ? error.message : "Could not finish connecting this app");
      });
    };
    retry();
    window.addEventListener("focus", retry);
    document.addEventListener("visibilitychange", retry);
    return () => {
      window.removeEventListener("focus", retry);
      document.removeEventListener("visibilitychange", retry);
    };
  }, [settlePending]);

  // Back from a sign-in that started here: say what failed, then drop `done` / `failed` / `reason`
  // so a reload or Back does not repeat it. Success is announced by `settlePending` above.
  useEffect(() => {
    const notice = connectReturnNotice(location.pathname, location.search);
    if (!notice) return;
    const pending = readPendingAppConnectScope();
    if (pending && notice.failed.includes(pending.toolkit)) clearPendingAppConnectScope();
    // Fixed id: two composers on one page must not stack the same message.
    if (notice.failureText) toast.error(notice.failureText, { id: "app-connect-return-failed" });
    navigate(
      { pathname: location.pathname, search: notice.search, hash: location.hash },
      { replace: true, state: location.state },
    );
  }, [location.hash, location.pathname, location.search, location.state, navigate]);

  useEffect(() => {
    const handle = (event: Event) => {
      const attachment = eventAttachment(event);
      if (!attachment) return;
      setStatus(null);
      // An Awesomic MCP app is added on its own page in Explore, never through the partner's dialog.
      // The chip is stored text: follow only an Explore app path, else land on the Apps list.
      if (attachment.kind === "app" && attachment.meta.appKind === "mcp") {
        const href = attachment.meta.href;
        navigate(href?.startsWith("/explore/apps/") ? href : "/explore?type=apps");
        return;
      }
      if (attachment.kind === "skill") {
        void getSkill(attachment.ref)
          .then((loaded) => {
            if (!loaded) throw new Error(`${attachment.title} is no longer available`);
            setSkill(loaded);
            setSkillOpen(true);
          })
          .catch((error: unknown) => toast.error(error instanceof Error ? error.message : "Could not load this skill"));
        return;
      }
      setOpen(true);
      setLoading(true);
      void getAppsCatalog({ q: attachment.title })
        .then((catalog) => {
          if (!catalog.enabled) throw new Error("Apps are unavailable right now");
          const match = [...catalog.verified, ...catalog.firstParty, ...catalog.apps].find(
            (entry) => entry.toolkit === attachment.ref,
          );
          if (!match) throw new Error(`${attachment.title} is no longer available`);
          if (match.connectsVia === "github_app") {
            // Awesomic signs this one in itself: no scope to pick, straight to its sign-in.
            setOpen(false);
            startFirstPartySignIn(match.connectsVia);
            return;
          }
          // Only the partner's apps connect in this dialog; any other app is added on its own page.
          if (match.connectsVia !== "partner") {
            setOpen(false);
            navigate(`/explore/apps/${encodeURIComponent(match.toolkit)}`);
            return;
          }
          setApp(match);
          setIosHandoffAvailable(catalog.iosHandoffAvailable);
        })
        .catch((error: unknown) => {
          toast.error(error instanceof Error ? error.message : "Could not load this app");
          setOpen(false);
        })
        .finally(() => setLoading(false));
    };
    window.addEventListener(EXPLORE_CONNECT_REQUEST_EVENT, handle);
    return () => window.removeEventListener(EXPLORE_CONNECT_REQUEST_EVENT, handle);
  }, [navigate, setStatus]);

  return (
    <>
      <ConnectDialog
        target={app ? { kind: "app", app } : null}
        open={open}
        onOpenChange={setOpen}
        projects={projects.projects}
        busy={loading || connecting}
        allowTeam={Boolean(user?.teamId)}
        teamReason="Join a team to add this for the whole team"
        {...(projects.error
          ? { projectReason: "Couldn't load your projects — try again", onRetryProjects: projects.retry }
          : {})}
        onAdd={(scope) => {
          if (!app || loading) return;
          void connect(app, scope, {
            returnTo: `${location.pathname}${location.search}`,
            iosHandoffAvailable,
            onInstant: () => settlePending(),
          });
        }}
      />
      {skill ? (
        <SkillConnectDialog
          skill={skill}
          open={skillOpen}
          onOpenChange={setSkillOpen}
          projectId={projectId}
          onChanged={(_, connected) =>
            useComposerAttachmentStore.getState().updateExplore("skill", skill.id, { connected })
          }
        />
      ) : null}
      <ConnectStatusAlert status={status} onDismiss={() => setStatus(null)} />
    </>
  );
}
