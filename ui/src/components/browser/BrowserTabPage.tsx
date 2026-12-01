import { type ReactNode, type RefObject, useCallback, useEffect, useRef, useState } from "react";
import { useLocation, useNavigate } from "react-router-dom";
import { toast } from "sonner";
import { type BrowserTab, browserErrorCode, navigateBrowserTab } from "../../api/browser";
import { type BrowserViewerMessage, browserTabPath, parseBrowserTabPath } from "../../lib/browser-contract";
import { copyText } from "../../lib/clipboard";
import { openExternalUrl } from "../../lib/desktop-external-links";
import { useProjectStore } from "../../stores/project-store";
import { useTabsStore } from "../../stores/tabs-store";
import { MOBILE_NAV_RESERVE_CLASS } from "../prompt/composer-mobile/use-mobile-composer-dock";
import { useIsFocusedPane } from "../tabs/pane-router";
import { Skeleton, TooltipProvider, useIsMobile } from "../ui";
import { cn } from "../ui/cn";
import type { AddressFieldHandle } from "./BrowserAddressField";
import { BrowserNewTab } from "./BrowserNewTab";
import { BrowserKeyboardButton, BrowserKeyRow, BrowserTabSheet, usePhoneKeyRow } from "./BrowserPhoneControls";
import {
  BrowserBlockedPanel,
  BrowserClosedPanel,
  BrowserCrashedOverlay,
  BrowserDisconnectedPill,
  BrowserSlowNotice,
  BrowserStartingPanel,
  BrowserUnavailablePanel,
} from "./BrowserStatePanels";
import { BrowserToolbar } from "./BrowserToolbar";
import { BrowserViewport, type BrowserViewportHandle } from "./BrowserViewport";
import { displayHost, hostOf, isNewTabUrl, NEW_TAB_URL } from "./browser-address";
import { startBrowserSession } from "./browser-session";
import { useBrowserStore } from "./browser-store";
import { type DecodedFrame, decodedFrameSize } from "./browser-stream";
import { openBrowserUrl, openInsteadOfBrokenBrowserPath } from "./browser-tabs";
import { BROWSER_COPY } from "./browser-view-state";
import { SaveLoginDialog } from "./SaveLoginDialog";
import { useBrowserControl } from "./use-browser-control";
import { useBrowserHostMessages } from "./use-browser-host-messages";
import { useBrowserStream } from "./use-browser-stream";
import { useBrowserTabCreation } from "./use-browser-tab-creation";
import { useStreamRecovery } from "./use-stream-recovery";

/** `/projects/:projectId/browser/:tabId` — one tab of the person's browser on the project's computer. */
export function BrowserTabPage() {
  const { pathname } = useLocation();
  const navigate = useNavigate();
  const parsed = parseBrowserTabPath(pathname);
  if (!parsed) {
    // `url` is null, so the panel offers only "Open a new tab".
    return (
      <BrowserClosedPanel
        url={null}
        onReopen={() => openInsteadOfBrokenBrowserPath(pathname, navigate)}
        onNewTab={() => openInsteadOfBrokenBrowserPath(pathname, navigate)}
      />
    );
  }
  return <BrowserTabView key={parsed.tabId} projectId={parsed.projectId} tabId={parsed.tabId} />;
}

/** The tab carries the page's own name, like any browser. */
function useTabTitle(localTabId: string | null, tab: BrowserTab | null) {
  const retitleTab = useTabsStore((state) => state.retitleTab);
  useEffect(() => {
    if (!localTabId || !tab) return;
    retitleTab(localTabId, isNewTabUrl(tab.url) ? "New tab" : tab.title.trim() || displayHost(tab.url) || "New tab");
  }, [localTabId, retitleTab, tab]);
}

type BrowserSessionView = ReturnType<typeof useBrowserStore.getState>["sessions"][string];

/** What the tab shows while it cannot show the page (unavailable, closed, starting), or null. */
function statePanel({
  session,
  url,
  tab,
  closed,
  creation,
  onRetry,
  onReplace,
}: {
  session: BrowserSessionView | undefined;
  url: string | null;
  tab: BrowserTab | null;
  closed: boolean;
  creation: { failed: boolean; blocked: string | null; startedAt: number };
  onRetry: () => void;
  onReplace: (reopen?: string) => void;
}): ReactNode {
  if (session?.status === "unavailable")
    return <BrowserUnavailablePanel reason={session.reason} url={url} onRetry={onRetry} />;
  if (creation.blocked !== null)
    return <BrowserBlockedPanel host={creation.blocked} overlay={false} onGoBack={() => onReplace()} />;
  if (creation.failed) return <BrowserUnavailablePanel reason="start_failed" url={url} onRetry={onRetry} />;
  if (closed)
    return (
      <BrowserClosedPanel
        url={tab?.url ?? null}
        onReopen={(reopen) => onReplace(reopen)}
        onNewTab={() => onReplace()}
      />
    );
  if (tab && session?.status === "ready") return null;
  const stage = session?.status === "starting" ? session.stage : "waking_computer";
  const startedAt = session?.status === "starting" ? session.startedAt : creation.startedAt;
  return <BrowserStartingPanel stage={stage} startedAt={startedAt} url={url} />;
}

function copyPageAddress(url: string) {
  void copyText(url).then((outcome) =>
    outcome === "copied" ? toast.success("Page address copied") : toast.error("Couldn't copy the address"),
  );
}

/** Draws each frame the stream decodes onto the page's canvas, sized to the frame's own pixels. */
function useCanvasSink(canvasRef: RefObject<HTMLCanvasElement | null>) {
  return useRef({
    draw: (frame: DecodedFrame) => {
      const canvas = canvasRef.current;
      const context = canvas?.getContext("2d", { alpha: false, desynchronized: true });
      if (!canvas || !context) return;
      const { width, height } = decodedFrameSize(frame);
      if (canvas.width !== width) canvas.width = width;
      if (canvas.height !== height) canvas.height = height;
      context.drawImage(frame, 0, 0);
    },
  }).current;
}

/** Cmd/Ctrl+L: the address field, while this pane is the one in front. */
function useAddressShortcut(active: boolean, addressRef: RefObject<AddressFieldHandle | null>) {
  useEffect(() => {
    if (!active) return;
    const onKey = (event: KeyboardEvent) => {
      if ((event.metaKey || event.ctrlKey) && !event.shiftKey && !event.altKey && event.key.toLowerCase() === "l") {
        event.preventDefault();
        addressRef.current?.focus();
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [active, addressRef]);
}

function BrowserTabView({ projectId, tabId }: { projectId: string; tabId: string }) {
  const focusedPane = useIsFocusedPane();
  const phone = useIsMobile();
  const path = browserTabPath(projectId, tabId);
  const localTab = useTabsStore((state) => state.tabs.find((tab) => tab.path === path) ?? null);
  const project = useProjectStore((state) => state.projects.find((item) => item.id === projectId) ?? null);
  const session = useBrowserStore((state) => state.sessions[projectId]);
  const pending = useBrowserStore((state) => state.pending[tabId]);
  const tab = useBrowserStore((state) => state.tabs[tabId] ?? null);
  const gone = useBrowserStore((state) => Boolean(state.gone[tabId]));
  const [synced, setSynced] = useState(false);
  const [saveLoginOpen, setSaveLoginOpen] = useState(false);
  const [sticky, setSticky] = useState({ shift: false, ctrl: false });
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const viewportRef = useRef<BrowserViewportHandle | null>(null);
  const addressRef = useRef<AddressFieldHandle | null>(null);
  const keyRow = usePhoneKeyRow(viewportRef);

  // Wake the person's browser; every tab of the project shares one start.
  const start = useCallback(() => startBrowserSession(projectId).then(() => setSynced(true)), [projectId]);
  useEffect(() => {
    void start();
  }, [start]);

  const ready = session?.status === "ready";
  const creation = useBrowserTabCreation({ projectId, tabId, ready });
  // Try again: wake the browser again if needed, and make the tab again if that failed.
  const retry = () => {
    creation.retry();
    void start();
  };

  useTabTitle(localTab?.id ?? null, tab);

  const streamEnabled = ready && Boolean(tab) && !gone && !pending;
  const sink = useCanvasSink(canvasRef);
  const host = useBrowserHostMessages({ projectId, tabId, viewportRef });

  const stream = useBrowserStream({ projectId, tabId, enabled: streamEnabled, sink, onMessage: host.onMessage });
  const connected = stream.status.kind === "open";

  const recovery = useStreamRecovery({
    projectId,
    tabId,
    status: stream.status,
    start,
    reconnect: stream.reconnect,
  });

  const send = stream.send;
  const { control, takeControl, takeOver, giveBack } = useBrowserControl({ tabId, tab, send, viewportRef });

  const goTo = (url: string) => {
    if (connected) send({ type: "navigate", url });
    else
      navigateBrowserTab(projectId, tabId, { url })
        .then((next) => useBrowserStore.getState().upsertTab(projectId, next))
        .catch((error: unknown) => {
          if (browserErrorCode(error) === "browser_address_blocked") {
            host.setBlocked(hostOf(url));
            return;
          }
          console.warn("[browser] navigate failed", error);
          toast.error("Couldn't open that page. Try again.");
        });
    useBrowserStore.getState().patchTab(tabId, { url, loading: true });
    requestAnimationFrame(() => viewportRef.current?.focus());
  };
  const history = (action: "back" | "forward" | "reload" | "stop") => {
    send({ type: "history", action });
    if (action === "reload") host.setCrashed(false);
  };
  // Back to where the tab was, or to a new tab when the blocked address was its first page.
  const leaveBlocked = () => {
    host.setBlocked(null);
    if (tab?.canGoBack) history("back");
    else goTo(NEW_TAB_URL);
  };

  useAddressShortcut(focusedPane, addressRef);

  const url = tab?.url ?? pending?.url ?? null;

  const replaceWith = (reopen?: string) => {
    if (localTab) useTabsStore.getState().closeTab(localTab.id, { confirmed: true });
    openBrowserUrl(projectId, reopen);
  };
  const closed = gone || (ready && synced && !tab && !pending);
  const body = statePanel({ session, url, tab, closed, creation, onRetry: retry, onReplace: replaceWith });

  const agentDriving = control !== "none";
  const site = tab ? displayHost(tab.url) : "";

  return (
    <TooltipProvider delayDuration={400}>
      <div
        data-browser-tab
        className={cn(
          "style-mira flex h-full min-h-0 min-w-0 flex-1 flex-col bg-background text-foreground",
          // Phones keep the bottom tab bar; the page stops above it.
          phone && MOBILE_NAV_RESERVE_CLASS,
        )}
      >
        <BrowserToolbar
          projectId={projectId}
          url={tab?.url ?? pending?.url ?? ""}
          loading={Boolean(tab?.loading)}
          canGoBack={Boolean(tab?.canGoBack)}
          canGoForward={Boolean(tab?.canGoForward)}
          connected={connected && !body}
          control={control}
          addressRef={addressRef}
          leading={phone ? <BrowserTabSheet projectId={projectId} currentTabId={tabId} /> : undefined}
          onHistory={history}
          onNavigate={goTo}
          onTakeOver={takeOver}
          onGiveBack={giveBack}
          onSaveLogin={() => setSaveLoginOpen(true)}
          onOpenOutside={() => tab && openExternalUrl(tab.url)}
          onCopyAddress={() => tab && copyPageAddress(tab.url)}
        />
        {agentDriving && !body && (
          <p className="shrink-0 border-b border-border bg-muted/40 px-3 py-1 text-xs text-muted-foreground animate-fade-in">
            {BROWSER_COPY.agentNote}
          </p>
        )}
        {body ?? (
          <div className="relative flex min-h-0 flex-1 flex-col">
            <BrowserViewport
              canvasRef={canvasRef}
              send={send}
              connected={connected}
              dimmed={!connected || host.crashed}
              phone={phone}
              sticky={sticky}
              onStickyUsed={() => setSticky({ shift: false, ctrl: false })}
              onUserInput={takeControl}
              onKeyboardClose={keyRow.keyboardClosed}
              handleRef={viewportRef}
            />
            {tab && isNewTabUrl(tab.url) && <BrowserNewTab projectId={projectId} onNavigate={goTo} />}
            {host.crashed && <BrowserCrashedOverlay onReload={() => history("reload")} />}
            {host.blocked !== null && <BrowserBlockedPanel host={host.blocked} onGoBack={leaveBlocked} />}
            {stream.status.kind === "disconnected" && (
              <BrowserDisconnectedPill retryAt={stream.status.retryAt} onReconnect={recovery.reconnectByHand} />
            )}
            {stream.status.kind === "host_gone" && (
              <BrowserDisconnectedPill
                retryAt={recovery.hostGoneSpent ? null : Date.now()}
                onReconnect={recovery.reconnectByHand}
              />
            )}
            {stream.status.kind === "connecting" && !stream.hasFrame && <ConnectingShimmer />}
            {host.degraded && connected && <BrowserSlowNotice />}
            {phone && connected && !keyRow.shown && tab && !isNewTabUrl(tab.url) && host.blocked === null && (
              <BrowserKeyboardButton onClick={keyRow.show} />
            )}
          </div>
        )}
        {phone && keyRow.shown && connected && !body && (
          <BrowserKeyRow
            send={(message: BrowserViewerMessage) => send(message)}
            sticky={sticky}
            onStickyChange={setSticky}
            onKey={() => {
              takeControl();
              viewportRef.current?.focus();
            }}
            onDone={keyRow.done}
          />
        )}
        {tab && saveLoginOpen && (
          <SaveLoginDialog
            open
            onOpenChange={setSaveLoginOpen}
            projectId={projectId}
            projectName={project?.name?.trim() || "this project"}
            canShare={Boolean(project?.currentUserCanEdit)}
            tabId={tabId}
            site={site}
          />
        )}
      </div>
    </TooltipProvider>
  );
}

/** Before the first frame: a quiet skeleton of a page, never a blank white box. */
function ConnectingShimmer() {
  return (
    <div aria-hidden className="pointer-events-none absolute inset-0 flex flex-col gap-3 p-6">
      <Skeleton className="h-6 w-2/5" />
      <Skeleton className="h-3 w-4/5" />
      <Skeleton className="h-3 w-3/5" />
      <Skeleton className="mt-4 h-40 w-full rounded-lg" />
    </div>
  );
}
