import { Suspense, useEffect, useMemo, useState } from "react";
import { Navigate, Outlet, Route, Routes, useLocation, useParams, useSearchParams } from "react-router-dom";
import { TaskPrimaryResolver } from "@/components/task-primary/TaskPrimaryResolver";
import { fetchTaskDetail } from "./api/tasks";
import { LoginRoute } from "./components/auth/install-redirect";
import { AwesomicSettingsRoute, ConnectAwesomicRoute } from "./components/awesomic/awesomic-routes";
import { WelcomeLanding } from "./components/onboarding/welcome-landing";
import { PushClickNavigation } from "./components/push/PushClickNavigation";
import { PushSubscriptionLifecycle } from "./components/push/PushSubscriptionLifecycle";
import { DesktopNewTaskMenu } from "./components/shell/DesktopNewTaskMenu";
import { NativeExternalLinkPolicy } from "./components/shell/NativeExternalLinkPolicy";
import { ProtectedRoute, RequireProjectsFlag, SignedOutRedirect } from "./components/shell/ProtectedRoute";
import {
  eeAccountDeletionRoutes,
  eeAdminRoutes,
  eeBillingSettingsRoutes,
  eeBlackFridaySettingsRoutes,
  eeCompanySettingsRoutes,
  eeDevRoutes,
  eeMarketplaceRoutes,
  eePublicRoutes,
  eeReferralsRoutes,
  eeVideoEditorRoutes,
} from "./ee/routes";
import { useAuthTabSync } from "./hooks/use-auth-tab-sync";
import { useBlockBrowserZoom } from "./hooks/use-block-browser-zoom";
import { useNativeAccountSync } from "./hooks/use-native-account-sync";
import { usePendingNativeScanRoute } from "./hooks/use-qr-scan";
import { useSessionFocusRecheck } from "./hooks/use-session-focus-recheck";
import { useStudioTaskTitleResolution } from "./hooks/use-studio-task-title-resolution";
import { useTeamFavicon } from "./hooks/use-team-favicon";
import { AuthenticatedStudioShell } from "./layouts/AuthenticatedStudioShell";
import { DesktopPageFrame } from "./layouts/DesktopPageFrame";
import { SettingsIndexPage, SettingsLayout } from "./layouts/SettingsLayout";
import { ACCOUNT_UNAVAILABLE_PATH } from "./lib/account-unavailable";
import { CONNECT_AWESOMIC_PATH } from "./lib/awesomic-paths";
import { CONNECTED_ACCOUNT_PATH } from "./lib/connected-account";
import { legacyExploreRedirect, legacyNewTaskRedirect } from "./lib/explore-url-state";
import { GO_LINK_ROUTE, resolveGoLink } from "./lib/go-link";
import { lazyPage } from "./lib/lazy-page";
import { HOME_PATH, LOGIN_PATH, SIGNUP_PATH } from "./lib/new-task-draft";
import { QR_APPROVE_PATH, QR_LOGIN_PATH } from "./lib/qr-login-code";
import { SETTINGS_INDEX_PATH } from "./lib/settings-nav";
import { buildStudioDocumentTitle, getStudioTitleRouteIds } from "./lib/studio-document-title";
import { useStudioLanding } from "./lib/studio-home";
import { isUuid } from "./lib/uuid";
import { useVideoStudioEnabled } from "./lib/video-studio-availability";
import { WORKSHOP_ROUTE } from "./lib/workshops";
import { OAuthAuthorizePage } from "./pages/connect/OAuthAuthorizePage";
import { InstallPage } from "./pages/InstallPage";
import { useAuthStore } from "./stores/auth-store";
import { useProjectStore } from "./stores/project-store";
import { useTaskStore } from "./stores/task-store";

// Lazy-loaded page components (all non-critical pages).
// Awesomic-only pages (admin, billing, pricing, downloads, ...) are mounted from ./ee/routes.
const AccountSettingsPage = lazyPage(() =>
  import("./pages/AccountSettingsPage").then((m) => ({ default: m.AccountSettingsPage })),
);
const AccountDeletionStatusPage = lazyPage(() =>
  import("./pages/AccountDeletionStatusPage").then((m) => ({ default: m.AccountDeletionStatusPage })),
);
const ConnectedSettingsPage = lazyPage(() =>
  import("./pages/ConnectedSettingsPage").then((m) => ({ default: m.ConnectedSettingsPage })),
);
const AgentSettingsPage = lazyPage(() =>
  import("./pages/AgentSettingsPage").then((m) => ({ default: m.AgentSettingsPage })),
);
const ModelsSettingsPage = lazyPage(() =>
  import("./pages/ModelsSettingsPage").then((m) => ({ default: m.ModelsSettingsPage })),
);
const ChatPage = lazyPage(() => import("./pages/ChatPage").then((m) => ({ default: m.ChatPage })));
const AgentV2Page = lazyPage(() => import("./pages/AgentV2Page").then((m) => ({ default: m.AgentV2Page })));
const AppsConnectedPage = lazyPage(() =>
  import("./pages/AppsConnectedPage").then((m) => ({ default: m.AppsConnectedPage })),
);
const HumanTaskPage = lazyPage(() => import("./pages/HumanTaskPage").then((m) => ({ default: m.HumanTaskPage })));
const LinkTabPage = lazyPage(() => import("./pages/LinkTabPage").then((m) => ({ default: m.LinkTabPage })));
const BrowserTabPage = lazyPage(() =>
  import("./components/browser/BrowserTabPage").then((m) => ({ default: m.BrowserTabPage })),
);
const HomePage = lazyPage(() => import("./pages/HomePage").then((m) => ({ default: m.HomePage })));
const InvitePage = lazyPage(() => import("./pages/InvitePage").then((m) => ({ default: m.InvitePage })));
const JoinTeamPage = lazyPage(() => import("./pages/JoinTeamPage").then((m) => ({ default: m.JoinTeamPage })));
const WorkshopPage = lazyPage(() => import("./pages/WorkshopPage").then((m) => ({ default: m.WorkshopPage })));
const NewTaskPage = lazyPage(() => import("./pages/NewTaskPage").then((m) => ({ default: m.NewTaskPage })));
const PlaygroundCommentsPage = lazyPage(() =>
  import("./pages/PlaygroundCommentsPage").then((m) => ({ default: m.PlaygroundCommentsPage })),
);
const ProjectCanvasPage = lazyPage(() =>
  import("./pages/ProjectCanvasPage").then((m) => ({ default: m.ProjectCanvasPage })),
);
const ProjectsPage = lazyPage(() => import("./pages/ProjectsPage").then((m) => ({ default: m.ProjectsPage })));
const PublicAgentPreviewPage = lazyPage(() =>
  import("./pages/PublicAgentPreviewPage").then((m) => ({ default: m.PublicAgentPreviewPage })),
);
const QrApprovePage = lazyPage(() => import("./pages/QrApprovePage").then((m) => ({ default: m.QrApprovePage })));
const QrLoginPage = lazyPage(() => import("./pages/QrLoginPage").then((m) => ({ default: m.QrLoginPage })));
const MessagesPage = lazyPage(() => import("./pages/MessagesPage").then((m) => ({ default: m.MessagesPage })));
const RecentsPage = lazyPage(() => import("./pages/RecentsPage").then((m) => ({ default: m.RecentsPage })));
const ScheduledRunsPage = lazyPage(() =>
  import("./pages/ScheduledRunsPage").then((m) => ({ default: m.ScheduledRunsPage })),
);
const ShowcasePage = lazyPage(() => import("./pages/ShowcasePage").then((m) => ({ default: m.ShowcasePage })));
const TrendPreviewPage = lazyPage(() =>
  import("./pages/TrendPreviewPage").then((m) => ({ default: m.TrendPreviewPage })),
);
const TaskRedirect = lazyPage(() => import("./pages/TaskRedirect").then((m) => ({ default: m.TaskRedirect })));
const KeychainSettingsPage = lazyPage(() =>
  import("./pages/KeychainSettingsPage").then((m) => ({ default: m.KeychainSettingsPage })),
);
const TeamSettingsPage = lazyPage(() =>
  import("./pages/TeamSettingsPage").then((m) => ({ default: m.TeamSettingsPage })),
);
const TrendsIframePage = lazyPage(() =>
  import("./pages/TrendsIframePage").then((m) => ({ default: m.TrendsIframePage })),
);
const SubmissionCabinetPage = lazyPage(() =>
  import("./pages/SubmissionCabinetPage").then((m) => ({ default: m.SubmissionCabinetPage })),
);
const SubmitProjectPage = lazyPage(() =>
  import("./pages/SubmitProjectPage").then((m) => ({ default: m.SubmitProjectPage })),
);
const UsageSettingsPage = lazyPage(() =>
  import("./pages/UsageSettingsPage").then((m) => ({ default: m.UsageSettingsPage })),
);
const UserProfilePage = lazyPage(() => import("./pages/UserProfilePage").then((m) => ({ default: m.UserProfilePage })));
const VerifyEmailPage = lazyPage(() => import("./pages/VerifyEmailPage").then((m) => ({ default: m.VerifyEmailPage })));
const ConfirmEmailPage = lazyPage(() =>
  import("./pages/ConfirmEmailPage").then((m) => ({ default: m.ConfirmEmailPage })),
);
const VerifyAccessPage = lazyPage(() =>
  import("./pages/VerifyAccessPage").then((m) => ({ default: m.VerifyAccessPage })),
);
const ConnectedAccountPage = lazyPage(() =>
  import("./pages/ConnectedAccountPage").then((m) => ({ default: m.ConnectedAccountPage })),
);
const AccountUnavailablePage = lazyPage(() =>
  import("./pages/AccountUnavailablePage").then((m) => ({ default: m.AccountUnavailablePage })),
);
const VideoProjectsGallery = lazyPage(() =>
  import("./pages/VideoProjectsGallery").then((m) => ({ default: m.VideoProjectsGallery })),
);
const VideoStudioPage = lazyPage(() => import("./pages/VideoStudioPage").then((m) => ({ default: m.VideoStudioPage })));

function RoutesFallback() {
  return (
    <div className="flex items-center justify-center h-screen bg-muted">
      <div className="w-6 h-6 border-2 border-foreground border-t-transparent rounded-full animate-spin" />
    </div>
  );
}

function TrendsRoute() {
  const [searchParams] = useSearchParams();
  if (searchParams.get("iframe") === "true") return <TrendsIframePage />;
  const next = new URLSearchParams(searchParams);
  next.set("type", "made");
  return <Navigate to={`/explore?${next.toString()}`} replace />;
}

/** Old Inbox chat links still open the chat, now on its own page. */
function HiddenInboxChatRedirect() {
  const { taskId } = useParams();
  return <Navigate to={taskId ? `/tasks/${taskId}` : "/recents"} replace />;
}

/** Old-app email links and page redirects (`/go/<type>/<id>`) open the page the link means. */
function GoLinkRoute() {
  const { type, id } = useParams();
  return <Navigate to={resolveGoLink({ type, id })} replace />;
}

function LegacyNewTaskRedirect() {
  const location = useLocation();
  return <Navigate to={legacyNewTaskRedirect(location.search, location.hash)} replace />;
}

function LegacyExploreListRedirect({ type }: { type: "made" | "skills" | "apps" }) {
  const location = useLocation();
  return <Navigate to={`${legacyExploreRedirect(type, location.search)}${location.hash}`} replace />;
}

function LegacyExploreDetailRedirect({ type }: { type: "p" | "skills" | "apps" }) {
  const location = useLocation();
  const { itemId, slug, toolKey } = useParams();
  const key = itemId ?? slug ?? toolKey;
  const target = key ? `/explore/${type}/${encodeURIComponent(key)}` : "/explore";
  return <Navigate to={`${target}${location.search}${location.hash}`} replace />;
}

/** Which page a task id belongs to, when that is already known without asking
 *  the server: the id's own prefix or shape, or a task the client has already listed. */
export function knownTaskSource(
  taskId: string | undefined,
  tasks: { id: string; source?: "agent" | "human" | undefined }[],
): "agent" | "human" | null {
  if (!taskId) return null;
  if (taskId.startsWith("human_")) return "human";
  // The store is consulted before the shape check below, so a listed task always answers
  // from its own source rather than from how its id happens to look.
  const listed = tasks.find((task) => task.id === taskId);
  if (listed) return listed.source ?? null;
  // Studio's own task ids are UUIDs, so an unlisted id of any other shape can only be a
  // Marketplace task that was never projected locally — its card carries the Marketplace
  // hash. `GET /tasks/:id` rejects a non-UUID, and that rejection used to land the task on
  // the agent view, so answer from the id's shape instead of asking.
  return isUuid(taskId) ? null : "human";
}

function TaskPageResolver() {
  const { taskId } = useParams<{ taskId: string }>();
  return (
    <TaskPrimaryResolver
      taskId={taskId}
      loading={<TaskResolveFallback />}
      renderChat={(chatId) => <ChatPage resolvedChatId={chatId} />}
    >
      <LegacyTaskPageResolver />
    </TaskPrimaryResolver>
  );
}

function LegacyTaskPageResolver() {
  const { taskId } = useParams<{ taskId: string }>();
  // The list the client already holds carries `source`, so switching to a task
  // it knows renders immediately. The fetch is the fallback for a task opened
  // before the list arrived — a deep link or a reload. Selected as the answer
  // itself, not the list: any chat's activity updates the list, and re-rendering
  // here re-renders the whole chat page below.
  const known = useTaskStore((state) => knownTaskSource(taskId, state.tasks));
  const [fetched, setFetched] = useState<"agent" | "human" | null>(null);
  useEffect(() => {
    if (!taskId || known) return;
    let active = true;
    setFetched(null);
    void fetchTaskDetail(taskId)
      .then((task) => {
        if (active) setFetched(task.source === "human" ? "human" : "agent");
      })
      .catch(() => {
        if (active) setFetched("agent");
      });
    return () => {
      active = false;
    };
  }, [taskId, known]);
  const source = known ?? fetched;
  if (source === "human") return <HumanTaskPage />;
  if (source === "agent") return <AgentV2Page />;
  // Only reached when the task is genuinely unknown yet. Fills the content area
  // rather than the screen, so the sidebar and tab strip stay put.
  return <TaskResolveFallback />;
}

/** Content-area placeholder. RoutesFallback is `h-screen` because it stands in
 *  for the whole app before any shell exists; inside the shell that blanks the
 *  sidebar and tab strip too. */
function TaskResolveFallback() {
  return (
    <div className="flex h-full w-full items-center justify-center">
      <div className="size-6 animate-spin rounded-full border-2 border-foreground border-t-transparent" />
    </div>
  );
}

function ProjectCanvasRoute() {
  const [searchParams] = useSearchParams();
  const taskId = searchParams.get("task");
  if (taskId) return <Navigate to={`/tasks/${encodeURIComponent(taskId)}`} replace />;
  return <ProjectCanvasPage />;
}

function LegacyAppsRedirect() {
  return <LegacyExploreListRedirect type="apps" />;
}

function LegacyAppDetailRedirect() {
  const { toolKey } = useParams();
  const location = useLocation();
  const target = toolKey ? `/explore/apps/${encodeURIComponent(toolKey)}` : "/explore?type=apps";
  return <Navigate to={`${target}${location.search}${location.hash}`} replace />;
}

/**
 * Layout route element used for the studio root "/".
 *
 * The key reason this remains a layout route: React Router treats
 * separately-declared Route elements as different tree positions. Keeping
 * the root studio shell here preserves the old "/" mounting behaviour while
 * task deep links move to the v2 agent surface.
 *
 * The `<Outlet/>` is included to preserve the usual child-route contract
 * even though children here render nothing — some tests / future nested
 * routes will rely on it.
 */
function StudioRootShell() {
  const user = useAuthStore((s) => s.user);
  const isLoading = useAuthStore((s) => s.isLoading);
  const [searchParams] = useSearchParams();
  const location = useLocation();
  const prompt = searchParams.get("prompt");
  const landingUserId = !isLoading && user && !prompt && location.pathname === "/" ? user.id : null;
  const landing = useStudioLanding(landingUserId);

  if (isLoading || (landingUserId && !landing)) {
    return (
      <div className="flex items-center justify-center h-screen bg-muted">
        <div className="w-6 h-6 border-2 border-foreground border-t-transparent rounded-full animate-spin" />
      </div>
    );
  }

  if (user) {
    if (prompt) return <Navigate to={`/recents?${new URLSearchParams({ prompt }).toString()}`} replace />;
    if (location.pathname === "/" && landing) return <Navigate to={landing} replace />;
    return <Outlet />;
  }

  // Logged-out users: every studio route — including "/" — goes to login so
  // ProtectedRoute semantics are preserved (silent Marketplace sign-in first).
  // Marketing lives on the public homepage.
  if (prompt) return <SignedOutRedirect to={`/login?${new URLSearchParams({ prompt }).toString()}`} />;
  return <SignedOutRedirect to="/login" />;
}

export default function App() {
  const videoStudioEnabled = useVideoStudioEnabled();
  const checkSession = useAuthStore((s) => s.checkSession);
  useBlockBrowserZoom();
  useSessionFocusRecheck();
  useAuthTabSync();
  useTeamFavicon();
  usePendingNativeScanRoute();
  useNativeAccountSync();

  useEffect(() => {
    checkSession();
  }, [checkSession]);

  return (
    <>
      <StudioDocumentTitle />
      <PushSubscriptionLifecycle />
      <PushClickNavigation />
      <NativeExternalLinkPolicy />
      <DesktopNewTaskMenu />
      <Suspense fallback={<RoutesFallback />}>
        <Routes>
          <Route path={LOGIN_PATH} element={<LoginRoute />} />
          <Route path="/install" element={<InstallPage />} />
          <Route path="/oauth/authorize" element={<OAuthAuthorizePage />} />
          <Route path={CONNECT_AWESOMIC_PATH} element={<ConnectAwesomicRoute />} />
          {/* Public: a signed-out device signs in here from a QR code. */}
          <Route path={QR_LOGIN_PATH} element={<QrLoginPage />} />
          <Route path="/account-deletion/status" element={<AccountDeletionStatusPage />} />
          {eeAccountDeletionRoutes()}
          <Route path={SIGNUP_PATH} element={<LoginRoute />} />
          {eePublicRoutes()}
          <Route path="/verify-email" element={<VerifyEmailPage />} />
          <Route path="/confirm-email" element={<ConfirmEmailPage />} />
          <Route path="/verify-access" element={<VerifyAccessPage />} />
          <Route path={CONNECTED_ACCOUNT_PATH} element={<ConnectedAccountPage />} />
          <Route path={ACCOUNT_UNAVAILABLE_PATH} element={<AccountUnavailablePage />} />
          {/* Public: an app sign-in chain can end in a browser with no Awesomic session. */}
          <Route path="/apps/connected" element={<AppsConnectedPage />} />
          <Route path="/invite/:token" element={<InvitePage />} />
          <Route path="/join/:joinCode" element={<JoinTeamPage />} />
          {/* A workshop's sign-up link: create an account first, then connect a subscription and GitHub. */}
          <Route
            path={WORKSHOP_ROUTE}
            element={
              <ProtectedRoute signedOutTo={SIGNUP_PATH}>
                <WorkshopPage />
              </ProtectedRoute>
            }
          />
          <Route
            path={GO_LINK_ROUTE}
            element={
              <ProtectedRoute>
                <GoLinkRoute />
              </ProtectedRoute>
            }
          />
          {/* Full-window pages a signed-in user opens from the studio but that
           * render outside its shell. In the desktop app the frame gives them a
           * title bar with Back and room for the macOS traffic lights. */}
          <Route element={<DesktopPageFrame />}>
            <Route
              path="/agent-v2/:taskId"
              element={
                <ProtectedRoute>
                  <AgentV2Page />
                </ProtectedRoute>
              }
            />
            <Route
              path={QR_APPROVE_PATH}
              element={
                <ProtectedRoute>
                  <QrApprovePage />
                </ProtectedRoute>
              }
            />
            <Route path="/showcase/:itemId" element={<ShowcasePage />} />
            <Route path="/trends/:itemId/preview" element={<TrendPreviewPage />} />
            <Route path="/share/agent/:sessionId/preview" element={<PublicAgentPreviewPage />} />

            {/* Public user profile (name, avatar, AI activity, showcase). No
             * ProtectedRoute — visible to logged-out visitors; per-user visibility
             * is enforced server-side. */}
            <Route path="/u/:userId" element={<UserProfilePage />} />
          </Route>

          {import.meta.env.DEV && <Route path="/playground/preview-comments" element={<PlaygroundCommentsPage />} />}
          {eeDevRoutes()}

          {/*
           * AuthenticatedStudioShell wraps every route where a signed-in user
           * might want one-click project switching (rail + mobile sheet).
           * URL and auth semantics are unchanged — the shell is additive.
           * Logged-out traffic hitting "/" is redirected to /login by the
           * StudioRootShell child, so no chrome is mounted for it.
           */}
          <Route element={<AuthenticatedStudioShell />}>
            {settingsRoutes()}
            {eeAdminRoutes()}
            <Route
              path="/board"
              element={
                <ProtectedRoute>
                  <RequireProjectsFlag>
                    <WelcomeLanding>
                      <HomePage />
                    </WelcomeLanding>
                  </RequireProjectsFlag>
                </ProtectedRoute>
              }
            />
            <Route
              path="/link"
              element={
                <ProtectedRoute>
                  <LinkTabPage />
                </ProtectedRoute>
              }
            />
            {/* Inbox is hidden: Recents is the chats list. The page code stays
                in the repo but is never imported, so no chunk ships for it. */}
            <Route
              path="/chats/:chatId"
              element={
                <ProtectedRoute>
                  <ChatPage />
                </ProtectedRoute>
              }
            />
            <Route
              path="/messages"
              element={
                <ProtectedRoute>
                  <RequireProjectsFlag>
                    <MessagesPage />
                  </RequireProjectsFlag>
                </ProtectedRoute>
              }
            />
            <Route path="/inbox" element={<Navigate to="/recents" replace />} />
            <Route path="/inbox/:taskId" element={<HiddenInboxChatRedirect />} />
            <Route
              path="/recents"
              element={
                <ProtectedRoute>
                  <RequireProjectsFlag>
                    <WelcomeLanding>
                      <RecentsPage />
                    </WelcomeLanding>
                  </RequireProjectsFlag>
                </ProtectedRoute>
              }
            />
            {/* Explore is the New task page; /new and /new-task keep working for old links. */}
            <Route path="/new" element={<LegacyNewTaskRedirect />} />
            <Route path="/new-task" element={<LegacyNewTaskRedirect />} />
            <Route path="/explore/*" element={<NewTaskPage />} />
            <Route path="/explore-luma" element={<LegacyNewTaskRedirect />} />
            <Route
              path="/scheduled"
              element={
                <ProtectedRoute>
                  <RequireProjectsFlag>
                    <ScheduledRunsPage />
                  </RequireProjectsFlag>
                </ProtectedRoute>
              }
            />
            {videoStudioEnabled ? (
              <>
                <Route
                  path="/video-studio"
                  element={
                    <ProtectedRoute>
                      <RequireProjectsFlag>
                        <VideoProjectsGallery />
                      </RequireProjectsFlag>
                    </ProtectedRoute>
                  }
                />
                <Route
                  path="/video-studio/new"
                  element={
                    <ProtectedRoute>
                      <RequireProjectsFlag>
                        <VideoStudioPage />
                      </RequireProjectsFlag>
                    </ProtectedRoute>
                  }
                />
                <Route
                  path="/video-studio/:projectId"
                  element={
                    <ProtectedRoute>
                      <RequireProjectsFlag>
                        <VideoStudioPage />
                      </RequireProjectsFlag>
                    </ProtectedRoute>
                  }
                />
                {eeVideoEditorRoutes()}
              </>
            ) : (
              // Behind the sign-in check, so the redirect waits for the first answer about the switch
              // and a signed-out visitor signs in to the address they asked for.
              <Route
                path="/video-studio/*"
                element={
                  <ProtectedRoute>
                    <Navigate to="/explore" replace />
                  </ProtectedRoute>
                }
              />
            )}
            <Route path="/skills" element={<LegacyExploreListRedirect type="skills" />} />
            <Route path="/skills/:slug" element={<LegacyExploreDetailRedirect type="skills" />} />
            <Route path="/apps" element={<LegacyExploreListRedirect type="apps" />} />
            <Route path="/apps/:toolKey" element={<LegacyExploreDetailRedirect type="apps" />} />
            <Route
              path="/tools"
              element={
                <ProtectedRoute>
                  <LegacyAppsRedirect />
                </ProtectedRoute>
              }
            />
            <Route
              path="/tools/:toolKey"
              element={
                <ProtectedRoute>
                  <LegacyAppDetailRedirect />
                </ProtectedRoute>
              }
            />
            {/* Forum is hidden until it is ready; its code stays, unimported. */}
            <Route path="/forum/*" element={<Navigate to="/recents" replace />} />
            <Route path="/feedback" element={<Navigate to="/recents" replace />} />
            <Route
              path="/agent-tools"
              element={
                <ProtectedRoute>
                  <LegacyAppsRedirect />
                </ProtectedRoute>
              }
            />
            <Route
              path="/agent-tools/:toolKey"
              element={
                <ProtectedRoute>
                  <LegacyAppDetailRedirect />
                </ProtectedRoute>
              }
            />
            {/* Public: Trends gallery + preview are open to logged-out visitors.
             * Stays inside AuthenticatedStudioShell so signed-in users keep the
             * rail; the shell renders a bare Outlet (no sidebar) when there is
             * no user. Login-gated actions (Submit / Copy) are guarded in-page. */}
            <Route path="/trends" element={<TrendsRoute />} />
            <Route path="/trends/:itemId" element={<LegacyExploreDetailRedirect type="p" />} />
            {eeReferralsRoutes()}
            <Route
              path="/submissions"
              element={
                <ProtectedRoute>
                  <SubmissionCabinetPage />
                </ProtectedRoute>
              }
            />
            <Route
              path="/submissions/new"
              element={
                <ProtectedRoute>
                  <SubmitProjectPage />
                </ProtectedRoute>
              }
            />
            <Route
              path="/projects"
              element={
                <ProtectedRoute>
                  <RequireProjectsFlag>
                    <ProjectsPage />
                  </RequireProjectsFlag>
                </ProtectedRoute>
              }
            />
            {/*
             * Project workspace tabs-as-routes: Chats is the default tab at the
             * base `/projects/:id`; Files and Canvas get path suffixes so the
             * right-rail tabs are deep-linkable and the back button works. All
             * render ProjectCanvasRoute (which redirects `?task=` deep links to
             * /tasks/:id, otherwise renders ProjectCanvasPage and derives the
             * active tab from the pathname). `/sites` redirects to `/settings`.
             */}
            {[
              "/projects/:id",
              "/projects/:id/files",
              "/projects/:id/canvas",
              "/projects/:id/chats",
              "/projects/:id/server",
              "/projects/:id/settings",
              "/projects/:id/skills",
            ].map((path) => (
              <Route
                key={path}
                path={path}
                element={
                  <ProtectedRoute>
                    <RequireProjectsFlag>
                      <ProjectCanvasRoute />
                    </RequireProjectsFlag>
                  </ProtectedRoute>
                }
              />
            ))}
            <Route path="/projects/:id/sites" element={<Navigate to="../settings" relative="path" replace />} />
            {/* One tab of the person's own browser on the project's computer. */}
            <Route
              path="/projects/:id/browser/:tabId"
              element={
                <ProtectedRoute>
                  <RequireProjectsFlag>
                    <BrowserTabPage />
                  </RequireProjectsFlag>
                </ProtectedRoute>
              }
            />

            {/*
             * Projects-era task deep link. Resolves /t/:taskId → /projects/:projectId,
             * shipped before the Sprint 4 cutover (which flips /tasks/:taskId to this
             * resolver). Having both paths avoids churning inbound links from email /
             * Slack during rollout.
             */}
            <Route
              path="/t/:taskId"
              element={
                <ProtectedRoute>
                  <TaskRedirect />
                </ProtectedRoute>
              }
            />
            {eeMarketplaceRoutes()}

            {/* Root still owns the standalone studio shell. */}
            <Route element={<StudioRootShell />}>
              <Route path="/" element={null} />
            </Route>
            {/* `/tasks` is My Tasks by name (the Marketplace magic link asks for it). */}
            <Route path="/tasks" element={<Navigate to={HOME_PATH} replace />} />
            <Route
              path="/tasks/:taskId"
              element={
                <ProtectedRoute>
                  <TaskPageResolver />
                </ProtectedRoute>
              }
            />
          </Route>

          <Route path="*" element={<Navigate to="/" replace />} />
        </Routes>
      </Suspense>
    </>
  );
}

function StudioDocumentTitle() {
  const location = useLocation();
  const user = useAuthStore((s) => s.user);
  const tasks = useTaskStore((s) => s.tasks);
  const projects = useProjectStore((s) => s.projects);

  const { taskId } = useMemo(() => getStudioTitleRouteIds(location.pathname), [location.pathname]);
  // Fetch-loop fix lives in this hook: it remembers a definitively-404 task
  // and narrows its effect deps so the 15s task-list poll (or any other
  // unrelated store write) can't re-trigger the fetch. See its doc comment.
  const { resolvedTask, resolvedProject } = useStudioTaskTitleResolution(taskId, user !== null);

  const titleTasks = useMemo(
    () => (resolvedTask && !tasks.some((task) => task.id === resolvedTask.id) ? [resolvedTask, ...tasks] : tasks),
    [resolvedTask, tasks],
  );
  const titleProjects = useMemo(
    () =>
      resolvedProject && !projects.some((project) => project.id === resolvedProject.id)
        ? [resolvedProject, ...projects]
        : projects,
    [projects, resolvedProject],
  );
  const title = useMemo(
    () => buildStudioDocumentTitle({ pathname: location.pathname, tasks: titleTasks, projects: titleProjects }),
    [location.pathname, titleProjects, titleTasks],
  );

  useEffect(() => {
    if (typeof document === "undefined") return;
    document.title = title;
  }, [title]);

  return null;
}

/**
 * The settings route tree, mounted inside the studio shell: their sections are items of the
 * panel beside the icon rail, or of the Menu sheet on a phone, and the bottom bar stays on screen.
 */
function settingsRoutes() {
  return (
    <Route
      path={SETTINGS_INDEX_PATH}
      element={
        <ProtectedRoute>
          <SettingsLayout />
        </ProtectedRoute>
      }
    >
      <Route index element={<SettingsIndexPage />} />
      <Route path="team" element={<TeamSettingsPage />} />
      <Route path="account" element={<AccountSettingsPage />} />
      {eeCompanySettingsRoutes()}
      <Route path="agent" element={<AgentSettingsPage />} />
      <Route path="models" element={<ModelsSettingsPage />} />
      <Route path="keychain" element={<KeychainSettingsPage />} />
      <Route path="connected" element={<ConnectedSettingsPage />} />
      <Route path="awesomic" element={<AwesomicSettingsRoute />} />
      {eeBillingSettingsRoutes()}
      {eeBlackFridaySettingsRoutes()}
      <Route path="usage" element={<UsageSettingsPage />} />
    </Route>
  );
}
