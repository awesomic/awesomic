/**
 * One person's browser on the VM: their Chrome (over the CDP router), its
 * tabs, viewers, agent bridge and saved state. The host (`host.ts`) owns the
 * set of these; the server only talks to the host.
 */
import { randomUUID } from "node:crypto";
import {
  BROWSER_AGENT_ACTIVE_WINDOW_MS,
  BROWSER_STREAM_CLOSE,
  type BrowserHostMessage,
  type BrowserTabWire,
  isAgentOpenableUrl,
  USER_CONTROL_HOLD_MS,
} from "@/shared/browser-contract.ts";
import { redactUrlSecrets } from "@/shared/redact-url-secrets.ts";
import { AgentCli, cliText } from "./agent-cli.ts";
import { type AgentPlan, planAgentOp } from "./agent-plan.ts";
import { BrowserStateStore } from "./browser-state.ts";
import { CdpClient, CdpRouter, NulFramer } from "./cdp.ts";
import { type BrowserProcesses, launchBrowserProcesses } from "./chrome.ts";
import { HostError } from "./errors.ts";
import { decodeChooserFiles, stageChooserFiles } from "./file-chooser.ts";
import { inputCommands, isControlInput, keyEventCommands, PointerMoveCoalescer, parseViewerMessage } from "./input.ts";
import { captureViewport, redactPageText } from "./page-tools.ts";
import { blockedHostOf, cookieInSite, isShowableTabUrl, webOrigin } from "./state.ts";
import { TabStream, Viewer, type ViewerSocket } from "./stream.ts";
import { type BrowserUserIo, browserUserIo } from "./user-files.ts";
import type { BrowserUser } from "./users.ts";
import { browserUserPaths } from "./users.ts";
import type { HostCookie, HostLogin, HostState, StartBody } from "./wire.ts";

/** Page-opened tabs allowed per window without recent input from the person. */
const POPUP_BUDGET = 4;
const POPUP_WINDOW_MS = 2_000;
const RECENT_INPUT_MS = 1_000;
const LOAD_WAIT_MS = 15_000;
const MAX_AGENT_TEXT = 256 * 1024;
/** While the person keeps using a tab, its growing control hold is re-announced at most this often. */
const USER_CONTROL_REANNOUNCE_MS = 5_000;
/** Where Chrome commits a page that failed to load (a blocked host lands here too). */
const CHROME_ERROR_URL = "chrome-error://chromewebdata/";

interface Tab {
  id: string;
  targetId: string;
  sessionId: string;
  url: string;
  title: string;
  faviconUrl: string | null;
  loading: boolean;
  canGoBack: boolean;
  canGoForward: boolean;
  agentActiveAt: number | null;
  userControlUntil: number | null;
  /** The hold end the viewers were last told; a hold that keeps growing is re-announced now and then. */
  announcedControlUntil: number | null;
  stream: TabStream;
  /** The person's input to this tab, with pointer moves collapsed while one is in flight. */
  input: PointerMoveCoalescer;
  loadWaiters: Array<() => void>;
  storageEnabled: boolean;
  /** The page's open file chooser, intercepted; the viewer's answer fills it. */
  fileChooser: { backendNodeId: number; multiple: boolean } | null;
  /** The host the resolver rules kept this tab from loading; null once it shows anything else. */
  blockedHost: string | null;
}

function blockedError(host: string): HostError {
  return new HostError("browser_address_blocked", `Awesomic keeps ${host} out of the in-app browser.`);
}

/** A navigation (or a redirect) that ended on a blocked host fails with the blocked code, not as a load error. */
function throwIfBlocked(tab: Tab): void {
  if (tab.blockedHost) throw blockedError(tab.blockedHost);
}

interface AgentOpResult {
  tab: BrowserTabWire | null;
  text?: string;
  tabs?: BrowserTabWire[];
  image?: Uint8Array;
}

export class UserBrowser {
  status: "starting" | "running" | "stopped" = "starting";
  /** The resolver rules this browser started with; `/health` reports them. */
  resolverRules: string[] = [];
  lastActivityAt: number;
  lastExportAt = 0;
  private processes: BrowserProcesses | null = null;
  private router: CdpRouter | null = null;
  private cdp: CdpClient | null = null;
  private agent: AgentCli | null = null;
  private readonly tabs = new Map<string, Tab>();
  private readonly byTarget = new Map<string, Tab>();
  private readonly bySession = new Map<string, Tab>();
  /** Targets the host made for itself (the window anchor, the storage helper). */
  private readonly internalTargets = new Set<string>();
  /** targetId → tab id the host chose when it created the target. */
  private readonly claims = new Map<string, string>();
  private creating = 0;
  private creationWaiters: Array<() => void> = [];
  private store: BrowserStateStore | null = null;
  /** Each tab gets its own window (so every watched tab renders), sized like the first. */
  private windowSize = { width: 1280, height: 800 };
  private popupTimes: number[] = [];
  private lastUserInputAt = 0;
  private anchorSession: string | null = null;
  private exitHandler: (() => void) | null = null;
  /** Writes files in the user's tree (X cookie, agent config, picked uploads) as the browser user; tests replace it. */
  userIo: BrowserUserIo;

  constructor(
    readonly projectId: string,
    readonly userId: string,
    readonly user: BrowserUser,
    readonly display: number,
    private readonly cdpProxyUrl: string,
    private readonly now: () => number = Date.now,
  ) {
    this.lastActivityAt = now();
    this.userIo = browserUserIo(user);
  }

  /** The router agent-browser's loopback socket connects to. */
  get cdpRouter(): CdpRouter | null {
    return this.router;
  }

  onExit(handler: () => void): void {
    this.exitHandler = handler;
  }

  hasViewers(): boolean {
    for (const tab of this.tabs.values()) if (tab.stream.viewers.size > 0) return true;
    return false;
  }

  touch(): void {
    this.lastActivityAt = this.now();
  }

  // ── Lifecycle ───────────────────────────────────────────────────────────

  async start(body: StartBody): Promise<void> {
    const processes = await launchBrowserProcesses(
      this.user,
      this.display,
      {
        locale: body.locale,
        timezone: body.timezone,
        resolverRules: body.resolver_rules.join(","),
        window: body.viewport,
      },
      this.userIo,
    );
    this.processes = processes;
    const router = new CdpRouter((raw) => {
      processes.cdpIn.write(`${raw}\0`);
    });
    this.router = router;
    const framer = new NulFramer();
    processes.cdpOut.on("data", (chunk: Buffer) => framer.push(chunk, (raw) => router.receive(raw)));
    processes.cdpIn.on("error", () => {
      // The pipe closes when Chrome exits; the exit handler below cleans up.
    });
    processes.chrome.on("exit", () => this.handleChromeExit());
    await this.connect(new CdpClient(router), body);
    this.agent = new AgentCli(this.user, this.cdpProxyUrl);
    await this.agent.prepare(this.userIo);
    this.status = "running";
    this.touch();
  }

  /** Wires a connected Chrome: events, downloads, the window anchor, saved state and tabs. */
  async connect(cdp: CdpClient, body: StartBody): Promise<void> {
    this.resolverRules = body.resolver_rules;
    this.windowSize = body.viewport;
    this.cdp = cdp;
    this.subscribe(cdp);

    await cdp.send("Browser.getVersion");
    await cdp.send("Browser.setDownloadBehavior", {
      behavior: "allowAndName",
      downloadPath: browserUserPaths(this.user).downloads,
      eventsEnabled: true,
    });
    const { targetInfos } = (await cdp.send("Target.getTargets")) as { targetInfos?: Array<Record<string, unknown>> };
    const anchor = targetInfos?.find((info) => info.type === "page");
    if (anchor && typeof anchor.targetId === "string") {
      this.internalTargets.add(anchor.targetId);
      const { sessionId } = (await cdp.send("Target.attachToTarget", { targetId: anchor.targetId, flatten: true })) as {
        sessionId: string;
      };
      this.anchorSession = sessionId;
    }
    await cdp.send("Target.setDiscoverTargets", { discover: true });

    const store = new BrowserStateStore(cdp);
    this.store = store;
    await store.applyCookies(body.shared_logins, body.state?.cookies ?? []);
    await store.restoreLocalStorage(body.state?.local_storage ?? [], (targetId: string) =>
      this.internalTargets.add(targetId),
    );
    for (const saved of body.state?.tabs ?? []) {
      const url = isAgentOpenableUrl(saved.url) ? saved.url : "about:blank";
      await this.createTab(url, saved.tab_id, false).catch(() => {
        // One tab that cannot reopen must not keep the person out of the others.
      });
    }
  }

  /** Ends Chrome and everything under it; the host then wipes the user's tree. */
  shutdown(): void {
    if (this.status === "stopped") return;
    this.status = "stopped";
    // The whole browser went away (a stop, a restart for new rules): viewers start it again,
    // they are not told their tab was closed.
    for (const tab of this.tabs.values()) tab.stream.close(BROWSER_STREAM_CLOSE.hostGone, "browser stopped");
    this.tabs.clear();
    this.byTarget.clear();
    this.bySession.clear();
    this.cdp?.close(new HostError("browser_not_started", "The browser stopped."));
    this.router?.closeAll();
    this.processes?.chrome.kill("SIGKILL");
    this.processes?.xvfb.kill("SIGKILL");
  }

  private handleChromeExit(): void {
    if (this.status === "stopped") return;
    for (const tab of this.tabs.values()) {
      tab.stream.broadcast({ type: "crashed" });
      for (const viewer of tab.stream.viewers) viewer.socket.close(BROWSER_STREAM_CLOSE.hostGone, "browser stopped");
    }
    this.shutdown();
    this.exitHandler?.();
  }

  private requireCdp(): CdpClient {
    if (!this.cdp || this.status !== "running")
      throw new HostError("browser_not_started", "The browser is not running.");
    return this.cdp;
  }

  // ── CDP events ──────────────────────────────────────────────────────────

  private subscribe(cdp: CdpClient): void {
    cdp.on("Target.targetCreated", (params) => {
      const info = params.targetInfo as Record<string, unknown> | undefined;
      if (info?.type !== "page" || typeof info.targetId !== "string") return;
      if (typeof info.url === "string" && !isShowableTabUrl(info.url)) {
        this.closeUnshowable(info.targetId);
        return;
      }
      void this.adoptTarget(info.targetId, typeof info.openerId === "string" ? info.openerId : null);
    });
    cdp.on("Target.targetInfoChanged", (params) => {
      const info = params.targetInfo as Record<string, unknown> | undefined;
      if (info?.type === "page" && typeof info.targetId === "string" && typeof info.url === "string") {
        if (!isShowableTabUrl(info.url)) {
          this.closeUnshowable(info.targetId);
          return;
        }
      }
      const tab = typeof info?.targetId === "string" ? this.byTarget.get(info.targetId) : undefined;
      if (!tab || !info) return;
      const title = typeof info.title === "string" ? info.title : tab.title;
      const url = typeof info.url === "string" ? info.url : tab.url;
      if (title !== tab.title || url !== tab.url) {
        const titled = title !== tab.title;
        tab.title = title;
        tab.url = url;
        this.sendTab(tab);
        if (titled) this.announceTitle(tab);
      }
    });
    cdp.on("Target.targetDestroyed", (params) => {
      if (typeof params.targetId === "string") this.dropTab(params.targetId);
    });
    cdp.on("Target.targetCrashed", (params) => {
      const tab = typeof params.targetId === "string" ? this.byTarget.get(params.targetId) : undefined;
      tab?.stream.broadcast({ type: "crashed" });
    });
    cdp.on("Target.detachedFromTarget", (params) => {
      const tab = typeof params.sessionId === "string" ? this.bySession.get(params.sessionId) : undefined;
      if (tab) this.dropTab(tab.targetId);
    });
    cdp.on("Browser.downloadWillBegin", (params) => {
      const fileName =
        typeof params.suggestedFilename === "string" ? params.suggestedFilename.slice(0, 255) : "download";
      const tab = typeof params.frameId === "string" ? this.byTarget.get(params.frameId) : undefined;
      const message: BrowserHostMessage = { type: "download_blocked", file_name: fileName };
      if (tab) tab.stream.broadcast(message);
      else for (const each of this.tabs.values()) each.stream.broadcast(message);
      if (typeof params.guid === "string") {
        cdp.send("Browser.cancelDownload", { guid: params.guid }).catch(() => {
          // A download that already finished lands in the private dir and is wiped with it.
        });
      }
    });
    const onTab = (handler: (tab: Tab, params: Record<string, unknown>) => void) => {
      return (params: Record<string, unknown>, sessionId: string | undefined) => {
        const tab = sessionId ? this.bySession.get(sessionId) : undefined;
        if (tab) handler(tab, params);
      };
    };
    cdp.on(
      "Page.screencastFrame",
      onTab((tab, params) => tab.stream.onFrame(params)),
    );
    cdp.on(
      "Page.frameNavigated",
      onTab((tab, params) => {
        const frame = params.frame as Record<string, unknown> | undefined;
        if (!frame || frame.parentId || typeof frame.url !== "string") return;
        if (!isShowableTabUrl(frame.url)) {
          this.closeUnshowable(tab.targetId);
          return;
        }
        tab.blockedHost =
          frame.url === CHROME_ERROR_URL && typeof frame.unreachableUrl === "string"
            ? blockedHostOf(frame.unreachableUrl, this.resolverRules)
            : null;
        this.mainFrameNavigated(
          tab,
          frame.url + (typeof frame.urlFragment === "string" ? frame.urlFragment : ""),
          false,
        );
        // Chrome shows its "can't be reached" page; viewers say Awesomic keeps the address out instead.
        if (tab.blockedHost) tab.stream.broadcast({ type: "blocked", host: tab.blockedHost });
      }),
    );
    cdp.on(
      "Page.navigatedWithinDocument",
      onTab((tab, params) => {
        if (params.frameId === tab.targetId && typeof params.url === "string")
          this.mainFrameNavigated(tab, params.url, true);
      }),
    );
    cdp.on(
      "Page.frameStartedLoading",
      onTab((tab, params) => {
        if (params.frameId !== tab.targetId || tab.loading) return;
        tab.loading = true;
        this.sendTab(tab);
      }),
    );
    cdp.on(
      "Page.frameStoppedLoading",
      onTab((tab, params) => {
        if (params.frameId === tab.targetId) this.loaded(tab);
      }),
    );
    cdp.on(
      "Page.loadEventFired",
      onTab((tab) => {
        this.loaded(tab);
        void this.refreshInfo(tab).then(() => this.refreshFavicon(tab));
      }),
    );
    cdp.on(
      "Page.javascriptDialogOpening",
      onTab((tab, params) => {
        const kind = params.type;
        if (kind !== "alert" && kind !== "confirm" && kind !== "prompt" && kind !== "beforeunload") return;
        if (tab.stream.viewers.size === 0) {
          // Nobody to ask: let alerts and leave-page prompts through, refuse the rest.
          const accept = kind === "alert" || kind === "beforeunload";
          cdp.send("Page.handleJavaScriptDialog", { accept }, tab.sessionId).catch(() => undefined);
          return;
        }
        tab.stream.broadcast({
          type: "dialog",
          kind,
          message: typeof params.message === "string" ? params.message.slice(0, 2_000) : "",
          ...(typeof params.defaultPrompt === "string" ? { default_prompt: params.defaultPrompt.slice(0, 2_000) } : {}),
        });
      }),
    );
    cdp.on(
      "Page.fileChooserOpened",
      onTab((tab, params) => {
        if (typeof params.backendNodeId !== "number") return;
        const multiple = params.mode === "selectMultiple";
        tab.fileChooser = { backendNodeId: params.backendNodeId, multiple };
        tab.stream.broadcast({ type: "file_chooser", multiple });
      }),
    );
  }

  private mainFrameNavigated(tab: Tab, url: string, sameDocument: boolean): void {
    // A new document has no title yet; the old one belonged to the previous page.
    if (!sameDocument && url !== tab.url) tab.title = "";
    tab.url = url;
    const origin = webOrigin(url);
    if (origin) this.store?.visit(origin);
    tab.stream.broadcast({ type: "navigated", tab_id: tab.id, url, title: tab.title });
    void this.refreshHistory(tab);
  }

  /** The page's title arrived after its navigation: say it again so history names the page right. */
  private announceTitle(tab: Tab): void {
    if (tab.title.trim() && webOrigin(tab.url))
      tab.stream.broadcast({ type: "navigated", tab_id: tab.id, url: tab.url, title: tab.title });
  }

  private loaded(tab: Tab): void {
    const changed = tab.loading;
    tab.loading = false;
    const waiters = tab.loadWaiters;
    tab.loadWaiters = [];
    for (const resolve of waiters) resolve();
    if (changed) this.sendTab(tab);
  }

  private async refreshHistory(tab: Tab): Promise<void> {
    const cdp = this.cdp;
    if (!cdp) return;
    try {
      const history = (await cdp.send("Page.getNavigationHistory", {}, tab.sessionId)) as {
        currentIndex?: number;
        entries?: unknown[];
      };
      const index = history.currentIndex ?? 0;
      tab.canGoBack = index > 0;
      tab.canGoForward = index < (history.entries?.length ?? 1) - 1;
      this.sendTab(tab);
    } catch {
      // The tab closed mid-navigation; its destroy event removes it.
    }
  }

  /** Re-reads url and title from Chrome (title-change events are not reliable). */
  private async refreshInfo(tab: Tab): Promise<void> {
    const cdp = this.cdp;
    if (!cdp) return;
    try {
      const { targetInfo } = (await cdp.send("Target.getTargetInfo", { targetId: tab.targetId })) as {
        targetInfo?: Record<string, unknown>;
      };
      const url = typeof targetInfo?.url === "string" ? targetInfo.url : tab.url;
      const title = typeof targetInfo?.title === "string" ? targetInfo.title : tab.title;
      if (url === tab.url && title === tab.title) return;
      const titled = title !== tab.title;
      tab.url = url;
      tab.title = title;
      this.sendTab(tab);
      if (titled) this.announceTitle(tab);
    } catch {
      // Closed already; the destroy event drops it.
    }
  }

  private async refreshFavicon(tab: Tab): Promise<void> {
    const cdp = this.cdp;
    const origin = webOrigin(tab.url);
    if (!cdp || !origin) return;
    let href: unknown = null;
    try {
      const evaluated = (await cdp.send(
        "Runtime.evaluate",
        {
          expression: `(() => { const l = document.querySelector('link[rel~="icon"]'); return l ? l.href : null; })()`,
          returnByValue: true,
        },
        tab.sessionId,
      )) as { result?: { value?: unknown } };
      href = evaluated.result?.value ?? null;
    } catch {
      // A page mid-navigation has no document to ask; the origin default below stands.
    }
    const icon = typeof href === "string" && href.length < 2_048 && webOrigin(href) ? href : `${origin}/favicon.ico`;
    if (icon !== tab.faviconUrl) {
      tab.faviconUrl = icon;
      this.sendTab(tab);
    }
  }

  private sendTab(tab: Tab): void {
    tab.stream.broadcast({ type: "tab", tab: this.toWire(tab) });
  }

  // ── Tabs ────────────────────────────────────────────────────────────────

  private async settleCreations(): Promise<void> {
    if (this.creating === 0) return;
    await new Promise<void>((resolve) => this.creationWaiters.push(resolve));
  }

  /**
   * Chrome's own pages, DevTools, extensions and local files are never shown,
   * streamed or driven: whatever opened one (a browser shortcut, Chrome's UI,
   * a page), the target is closed and its tab, if any, goes with it.
   */
  private closeUnshowable(targetId: string): void {
    if (this.internalTargets.has(targetId)) return;
    this.claims.delete(targetId);
    this.dropTab(targetId);
    this.cdp?.send("Target.closeTarget", { targetId }).catch(() => {
      // Already gone; there is nothing left to show.
    });
  }

  private async adoptTarget(targetId: string, openerId: string | null): Promise<void> {
    await this.settleCreations();
    if (this.internalTargets.has(targetId) || this.byTarget.has(targetId)) return;
    const claimed = this.claims.get(targetId);
    this.claims.delete(targetId);
    if (!claimed) {
      const now = this.now();
      this.popupTimes = this.popupTimes.filter((at) => now - at < POPUP_WINDOW_MS);
      if (now - this.lastUserInputAt > RECENT_INPUT_MS && this.popupTimes.length >= POPUP_BUDGET) {
        this.cdp?.send("Target.closeTarget", { targetId }).catch(() => undefined);
        return;
      }
      this.popupTimes.push(now);
    }
    const tab = await this.attachTab(targetId, claimed ?? randomUUID());
    if (!tab) return;
    const opener = openerId ? this.byTarget.get(openerId) : undefined;
    // A page-opened tab comes to the front of its window, which would stop the
    // opener's frames; the opener stays in front while someone watches it.
    if (opener && opener.stream.viewers.size > 0) {
      this.cdp?.send("Page.bringToFront", {}, opener.sessionId).catch(() => undefined);
    }
    const message: BrowserHostMessage = { type: "tab", tab: this.toWire(tab) };
    if (opener) opener.stream.broadcast(message);
    else if (!claimed) for (const each of this.tabs.values()) if (each !== tab) each.stream.broadcast(message);
  }

  private async attachTab(targetId: string, tabId: string): Promise<Tab | null> {
    const cdp = this.cdp;
    if (!cdp) return null;
    let sessionId: string;
    try {
      ({ sessionId } = (await cdp.send("Target.attachToTarget", { targetId, flatten: true })) as { sessionId: string });
    } catch {
      // The target closed before the host could attach; there is no tab to track.
      return null;
    }
    const tab: Tab = {
      id: tabId,
      targetId,
      sessionId,
      url: "about:blank",
      title: "",
      faviconUrl: null,
      loading: true,
      canGoBack: false,
      canGoForward: false,
      agentActiveAt: null,
      userControlUntil: null,
      announcedControlUntil: null,
      stream: new TabStream(cdp, sessionId, this.now),
      input: new PointerMoveCoalescer((command) => cdp.send(command.method, command.params, sessionId)),
      loadWaiters: [],
      storageEnabled: false,
      fileChooser: null,
      blockedHost: null,
    };
    this.tabs.set(tabId, tab);
    this.byTarget.set(targetId, tab);
    this.bySession.set(sessionId, tab);
    await Promise.all([
      cdp.send("Page.enable", {}, sessionId),
      cdp.send("Page.setInterceptFileChooserDialog", { enabled: true }, sessionId),
      cdp.send("Emulation.setFocusEmulationEnabled", { enabled: true }, sessionId),
      cdp.send("Runtime.runIfWaitingForDebugger", {}, sessionId),
    ]).catch(() => undefined);
    await this.refreshInfo(tab);
    return tab;
  }

  private dropTab(targetId: string): void {
    const tab = this.byTarget.get(targetId);
    if (!tab) return;
    tab.stream.broadcast({ type: "closed" });
    tab.stream.close();
    this.tabs.delete(tab.id);
    this.byTarget.delete(targetId);
    this.bySession.delete(tab.sessionId);
    for (const resolve of tab.loadWaiters) resolve();
  }

  private async createTab(url: string, tabId: string, waitForLoad: boolean): Promise<Tab> {
    const cdp = this.cdp;
    if (!cdp) throw new HostError("browser_not_started", "The browser is not running.");
    this.creating += 1;
    let targetId: string;
    try {
      ({ targetId } = (await cdp.send("Target.createTarget", {
        url,
        newWindow: true,
        width: this.windowSize.width,
        height: this.windowSize.height,
      })) as { targetId: string });
      this.claims.set(targetId, tabId);
    } finally {
      this.creating -= 1;
      if (this.creating === 0) {
        const waiters = this.creationWaiters;
        this.creationWaiters = [];
        for (const resolve of waiters) resolve();
      }
    }
    let tab = this.byTarget.get(targetId);
    for (let i = 0; !tab && i < 100; i += 1) {
      await Bun.sleep(20);
      tab = this.byTarget.get(targetId);
    }
    if (!tab) throw new HostError("browser_navigation_failed", "The tab did not open.");
    // Until Chrome reports its first navigation, the tab shows where it is going.
    if (tab.url === "about:blank") tab.url = url;
    if (waitForLoad) await this.waitForLoad(tab);
    return tab;
  }

  private waitForLoad(tab: Tab, timeoutMs = LOAD_WAIT_MS): Promise<void> {
    if (!tab.loading) return Promise.resolve();
    return new Promise((resolve) => {
      const timer = setTimeout(resolve, timeoutMs);
      tab.loadWaiters.push(() => {
        clearTimeout(timer);
        resolve();
      });
    });
  }

  private tab(tabId: string): Tab {
    const tab = this.tabs.get(tabId);
    if (!tab) throw new HostError("browser_tab_not_found", "That tab is not open.");
    return tab;
  }

  toWire(tab: Tab): BrowserTabWire {
    const now = this.now();
    return {
      tab_id: tab.id,
      url: tab.url,
      title: tab.title,
      favicon_url: tab.faviconUrl,
      loading: tab.loading,
      can_go_back: tab.canGoBack,
      can_go_forward: tab.canGoForward,
      agent_active_at:
        tab.agentActiveAt && now - tab.agentActiveAt < BROWSER_AGENT_ACTIVE_WINDOW_MS
          ? new Date(tab.agentActiveAt).toISOString()
          : null,
      user_control_until:
        tab.userControlUntil && tab.userControlUntil > now ? new Date(tab.userControlUntil).toISOString() : null,
    };
  }

  listTabs(): BrowserTabWire[] {
    return [...this.tabs.values()].map((tab) => this.toWire(tab));
  }

  async openTab(url: string): Promise<BrowserTabWire> {
    this.requireCdp();
    if (!isAgentOpenableUrl(url)) throw new HostError("browser_url_not_allowed", "Only web pages can be opened.");
    this.touch();
    return this.toWire(await this.createTab(url, randomUUID(), false));
  }

  async closeTab(tabId: string): Promise<void> {
    const cdp = this.requireCdp();
    const tab = this.tab(tabId);
    this.touch();
    await cdp.send("Target.closeTarget", { targetId: tab.targetId });
    this.dropTab(tab.targetId);
  }

  async navigate(
    tabId: string,
    to: { url: string } | { action: "back" | "forward" | "reload" | "stop" },
  ): Promise<BrowserTabWire> {
    const cdp = this.requireCdp();
    const tab = this.tab(tabId);
    this.touch();
    if ("url" in to) {
      if (!isAgentOpenableUrl(to.url)) throw new HostError("browser_url_not_allowed", "Only web pages can be opened.");
      tab.loading = true;
      const result = (await cdp.send("Page.navigate", { url: to.url }, tab.sessionId)) as { errorText?: string };
      if (result.errorText) {
        const blocked = blockedHostOf(to.url, this.resolverRules);
        if (blocked) throw blockedError(blocked);
        throw new HostError("browser_navigation_failed", result.errorText.slice(0, 200));
      }
    } else if (to.action === "reload") {
      tab.loading = true;
      await cdp.send("Page.reload", {}, tab.sessionId);
    } else if (to.action === "stop") {
      await cdp.send("Page.stopLoading", {}, tab.sessionId);
    } else {
      const history = (await cdp.send("Page.getNavigationHistory", {}, tab.sessionId)) as {
        currentIndex: number;
        entries: Array<{ id: number }>;
      };
      const entry = history.entries[history.currentIndex + (to.action === "back" ? -1 : 1)];
      if (!entry) return this.toWire(tab);
      tab.loading = true;
      await cdp.send("Page.navigateToHistoryEntry", { entryId: entry.id }, tab.sessionId);
    }
    return this.toWire(tab);
  }

  // ── Viewers ─────────────────────────────────────────────────────────────

  attachViewer(tabId: string, socket: ViewerSocket): Viewer {
    this.requireCdp();
    const tab = this.tab(tabId);
    const viewer = new Viewer(socket);
    viewer.send({ type: "tab", tab: this.toWire(tab) });
    if (tab.blockedHost) viewer.send({ type: "blocked", host: tab.blockedHost });
    tab.stream.add(viewer);
    this.touch();
    return viewer;
  }

  detachViewer(tabId: string, viewer: Viewer): void {
    this.tabs.get(tabId)?.stream.remove(viewer);
    this.touch();
  }

  viewerDrained(tabId: string, viewer: Viewer): void {
    this.tabs.get(tabId)?.stream.drained(viewer);
  }

  tick(): void {
    for (const tab of this.tabs.values()) tab.stream.tick();
  }

  async viewerMessage(tabId: string, viewer: Viewer, text: string): Promise<void> {
    const tab = this.tabs.get(tabId);
    const cdp = this.cdp;
    if (!tab || !cdp || this.status !== "running") return;
    const message = parseViewerMessage(text);
    if (!message) return;
    const now = this.now();
    if (isControlInput(message)) {
      this.lastUserInputAt = now;
      this.lastActivityAt = now;
      const holdUntil = now + USER_CONTROL_HOLD_MS;
      // Viewers learn the hold from tab updates: tell them when it starts, and again while the
      // person keeps going, or their devices show the hold ending under them.
      const announce =
        !tab.userControlUntil ||
        tab.userControlUntil <= now ||
        holdUntil - (tab.announcedControlUntil ?? 0) >= USER_CONTROL_REANNOUNCE_MS;
      tab.userControlUntil = holdUntil;
      if (announce) {
        tab.announcedControlUntil = holdUntil;
        this.sendTab(tab);
      }
    }
    const commands = inputCommands(message);
    if (commands) {
      for (const command of commands) tab.input.dispatch(command);
      return;
    }
    switch (message.type) {
      case "viewport":
        await tab.stream.setViewport(viewer, message);
        return;
      case "visible":
        tab.stream.setVisible(viewer, message.value);
        return;
      case "slow":
        tab.stream.reportSlow(viewer, message.behind_ms);
        return;
      case "take_over":
        // The control hold above is the whole effect.
        return;
      case "give_back":
        tab.userControlUntil = null;
        tab.announcedControlUntil = null;
        this.sendTab(tab);
        return;
      case "file_chooser_answer":
        await this.answerFileChooser(cdp, tab, message.files).catch((error: unknown) => {
          console.error("browser-host: file chooser answer failed", error instanceof Error ? error.message : "unknown");
        });
        return;
      case "dialog_answer":
        await cdp
          .send(
            "Page.handleJavaScriptDialog",
            {
              accept: message.accept,
              ...(message.prompt_text !== undefined ? { promptText: message.prompt_text } : {}),
            },
            tab.sessionId,
          )
          .catch(() => undefined);
        return;
      case "navigate":
        await this.navigate(tabId, { url: message.url }).catch(() => undefined);
        return;
      case "history":
        await this.navigate(tabId, { action: message.action }).catch(() => undefined);
        return;
      default:
        return;
    }
  }

  /** Fills the page's intercepted file chooser with the picked files; an empty list cancels it. */
  private async answerFileChooser(
    cdp: CdpClient,
    tab: Tab,
    picked: ReadonlyArray<{ name: string; data_base64: string }>,
  ): Promise<void> {
    const chooser = tab.fileChooser;
    tab.fileChooser = null;
    if (!chooser || picked.length === 0) return;
    const files = decodeChooserFiles(picked, chooser.multiple);
    const paths = await stageChooserFiles(browserUserPaths(this.user).uploads, files, this.userIo);
    await cdp.send("DOM.setFileInputFiles", { files: paths, backendNodeId: chooser.backendNodeId }, tab.sessionId);
    this.touch();
  }

  // ── Agent ───────────────────────────────────────────────────────────────

  async agentOp(op: unknown, tabId: string | null, args: Record<string, unknown>): Promise<AgentOpResult> {
    const cdp = this.requireCdp();
    const plan = planAgentOp(op, args);
    this.touch();
    if (plan.kind === "tabs") return { tab: null, tabs: this.listTabs() };
    if (plan.kind === "open" && !tabId) {
      // No tab is opened just to show the person a blocked address.
      const blocked = blockedHostOf(plan.url, this.resolverRules);
      if (blocked) throw blockedError(blocked);
      const tab = await this.createTab(plan.url, randomUUID(), true);
      tab.agentActiveAt = this.now();
      this.sendTab(tab);
      throwIfBlocked(tab);
      return { tab: this.toWire(tab) };
    }
    if (!tabId) throw new HostError("browser_op_not_allowed", "This operation needs a tab_id.");
    const tab = this.tab(tabId);
    if (tab.userControlUntil && tab.userControlUntil > this.now()) {
      throw new HostError("browser_user_in_control", "The person is using this tab; wait or ask them to hand it back.");
    }
    tab.agentActiveAt = this.now();
    this.sendTab(tab);
    return this.runPlan(cdp, tab, plan);
  }

  private async runPlan(cdp: CdpClient, tab: Tab, plan: AgentPlan): Promise<AgentOpResult> {
    switch (plan.kind) {
      case "open":
        // `open` with a tab navigates that tab (the agent's `navigate {url}`).
        await this.navigate(tab.id, { url: plan.url }).catch(async (error: unknown) => {
          // A redirect to a blocked host fails the navigation too; the error page it commits says which.
          if (!(error instanceof HostError) || error.code !== "browser_navigation_failed") throw error;
          await this.waitForLoad(tab);
          throwIfBlocked(tab);
          throw error;
        });
        await this.waitForLoad(tab);
        throwIfBlocked(tab);
        return { tab: this.toWire(tab) };
      case "history":
        await this.navigate(tab.id, { action: plan.action });
        await this.waitForLoad(tab);
        throwIfBlocked(tab);
        return { tab: this.toWire(tab) };
      case "close":
        await this.closeTab(tab.id);
        return { tab: null, tabs: this.listTabs() };
      case "read_meta":
        await this.refreshInfo(tab);
        // The agent gets the address without credentials a page put in it (tokens in the query, userinfo).
        return { tab: this.toWire(tab), text: plan.what === "url" ? redactUrlSecrets(tab.url) : tab.title };
      case "screenshot":
        return { tab: this.toWire(tab), image: await captureViewport(cdp, tab.sessionId) };
      case "press":
        for (const command of [
          ...keyEventCommands("down", plan.key, plan.code, plan.modifiers),
          ...keyEventCommands("up", plan.key, plan.code, plan.modifiers),
        ]) {
          await cdp.send(command.method, command.params, tab.sessionId);
        }
        return { tab: this.toWire(tab) };
      case "type": {
        const agent = this.requireAgent();
        await agent.run(tab.targetId, plan.argv, 10_000);
        if (plan.text) await cdp.send("Input.insertText", { text: plan.text }, tab.sessionId);
        return { tab: this.toWire(tab) };
      }
      case "cli": {
        const agent = this.requireAgent();
        const { data } = await agent.run(tab.targetId, plan.argv, plan.timeoutMs);
        if (!plan.redact) return { tab: this.toWire(tab) };
        const text = await redactPageText(cdp, tab.sessionId, cliText(data));
        return { tab: this.toWire(tab), text: text.slice(0, MAX_AGENT_TEXT) };
      }
      default:
        throw new HostError("browser_op_not_allowed", "Unknown browser operation.");
    }
  }

  private requireAgent(): AgentCli {
    if (!this.agent) throw new HostError("browser_not_started", "The browser is not running.");
    return this.agent;
  }

  // ── State ───────────────────────────────────────────────────────────────

  private requireStore(): BrowserStateStore {
    if (!this.store || this.status !== "running")
      throw new HostError("browser_not_started", "The browser is not running.");
    return this.store;
  }

  async exportState(): Promise<HostState> {
    // Stamped with the start time: activity during the export is not in it.
    const startedAt = this.now();
    const state = await this.requireStore().export(this.tabs.values());
    this.lastExportAt = startedAt;
    return state;
  }

  /** Injects logins other members just shared with the project; they win on their own site. */
  async addSharedLogins(logins: readonly HostLogin[]): Promise<void> {
    // Not the person's activity: it must not keep an idle browser open.
    await this.requireStore().addSharedLogins(logins);
  }

  async forgetSite(site: string): Promise<void> {
    const store = this.requireStore();
    if (!this.anchorSession) throw new HostError("browser_not_started", "The browser is not running.");
    await store.forgetSite(
      site,
      this.anchorSession,
      [...this.tabs.values()].map((tab) => tab.url),
    );
    this.touch();
  }

  /**
   * The person's own cookies for `site` and its subdomains (never ones a shared
   * login injected). The worker computes `site`, the tab's registrable domain.
   */
  async captureSiteCookies(tabId: string, site: string): Promise<{ site: string; url: string; cookies: HostCookie[] }> {
    const store = this.requireStore();
    const tab = this.tab(tabId);
    const host = webOrigin(tab.url) ? new URL(tab.url).hostname : null;
    if (!host) throw new HostError("browser_op_not_allowed", "This tab is not on a website.");
    if (!cookieInSite(host, site)) throw new HostError("browser_op_not_allowed", "The site does not match this tab.");
    const cookies = await store.siteCookies(site);
    this.touch();
    return { site, url: tab.url, cookies };
  }
}
