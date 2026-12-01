/**
 * The CDP half of a person's saved state: setting cookies and local storage at
 * start, exporting them for the worker's pull, forgetting a site, and reading
 * one site's own cookies for "Save login". Pure rules live in `state.ts`.
 */
import type { CdpClient } from "./cdp.ts";
import {
  cdpCookieParam,
  cookieInSite,
  exportLocalStorage,
  fromCdpCookie,
  isSharedCookie,
  loginSiteCookies,
  originInSite,
  ownCookies,
  sharedCookieTags,
  startCookies,
  VisitedOrigins,
  webOrigin,
} from "./state.ts";
import type { HostCookie, HostLogin, HostOriginStorage, HostState } from "./wire.ts";

const COOKIE_BATCH = 500;
/**
 * Per-origin storage forget-site clears. Never `all`/`cookies`: Chrome's cookie
 * clearing by origin can match far more than the origin (an origin like
 * `https://www.127.0.0.1` wipes every cookie); cookies are deleted one by one above.
 */
const ORIGIN_STORAGE_TYPES =
  "local_storage,indexeddb,websql,cache_storage,service_workers,file_systems,shared_storage,storage_buckets";
const HELPER_LOAD_TIMEOUT_MS = 3_000;
const STORAGE_HELPER_PAGE = Buffer.from("<!doctype html><title></title>").toString("base64");

/** What the store needs to know about an open tab. */
interface StateTab {
  id: string;
  url: string;
  title: string;
  sessionId: string;
  storageEnabled: boolean;
}

export class BrowserStateStore {
  /** Cookies a shared login set and nobody overrode: key → value. */
  private shared = new Map<string, string>();
  private readonly visited = new VisitedOrigins();
  /** Last known local storage per origin, for origins with no open tab. */
  private readonly cache = new Map<string, Array<[string, string]>>();

  constructor(private readonly cdp: CdpClient) {}

  visit(origin: string): void {
    this.visited.visit(origin);
  }

  /** The person's own imports and session first, other members' shared logins last on their own site (`startCookies`). */
  async applyCookies(logins: readonly HostLogin[], own: readonly HostCookie[]): Promise<void> {
    const { cookies, shared } = startCookies(logins, own);
    this.shared = shared;
    await this.setCookies(cookies);
  }

  /**
   * A login that became project-shared while this browser runs: same as the
   * last step of a start — its site's cookies are set over the person's own and tagged.
   */
  async addSharedLogins(logins: readonly HostLogin[]): Promise<void> {
    const shared = logins.filter((login) => login.shared);
    await this.setCookies(shared.flatMap(loginSiteCookies));
    for (const [key, value] of sharedCookieTags(shared)) this.shared.set(key, value);
  }

  private async setCookies(cookies: readonly HostCookie[]): Promise<void> {
    for (let i = 0; i < cookies.length; i += COOKIE_BATCH) {
      await this.cdp.send("Storage.setCookies", { cookies: cookies.slice(i, i + COOKIE_BATCH).map(cdpCookieParam) });
    }
  }

  /**
   * Writes saved local storage through a helper page whose every request is
   * answered locally (no network, no page scripts), one origin at a time.
   * `markInternal` keeps the helper out of the person's tabs.
   */
  async restoreLocalStorage(entries: readonly HostOriginStorage[], markInternal: (targetId: string) => void) {
    for (const entry of entries) {
      this.cache.set(entry.origin, entry.items);
      this.visited.visit(entry.origin);
    }
    const toWrite = entries.filter((entry) => entry.items.length > 0);
    if (toWrite.length === 0) return;
    const cdp = this.cdp;
    const { targetId } = (await cdp.send("Target.createTarget", { url: "about:blank", background: true })) as {
      targetId: string;
    };
    markInternal(targetId);
    const { sessionId } = (await cdp.send("Target.attachToTarget", { targetId, flatten: true })) as {
      sessionId: string;
    };
    const off = cdp.on("Fetch.requestPaused", (params, eventSession) => {
      if (eventSession !== sessionId || typeof params.requestId !== "string") return;
      const command =
        params.resourceType === "Document"
          ? {
              method: "Fetch.fulfillRequest",
              params: {
                requestId: params.requestId,
                responseCode: 200,
                responseHeaders: [{ name: "Content-Type", value: "text/html" }],
                body: STORAGE_HELPER_PAGE,
              },
            }
          : { method: "Fetch.failRequest", params: { requestId: params.requestId, errorReason: "BlockedByClient" } };
      cdp.send(command.method, command.params, sessionId).catch(() => undefined);
    });
    try {
      await cdp.send("Fetch.enable", { patterns: [{ urlPattern: "*", requestStage: "Request" }] }, sessionId);
      await cdp.send("Page.enable", {}, sessionId);
      for (const entry of toWrite) {
        const loaded = new Promise<void>((resolve) => {
          const timer = setTimeout(done, HELPER_LOAD_TIMEOUT_MS);
          const stop = cdp.on("Page.loadEventFired", (_params, eventSession) => {
            if (eventSession === sessionId) done();
          });
          function done() {
            clearTimeout(timer);
            stop();
            resolve();
          }
        });
        await cdp.send("Page.navigate", { url: `${entry.origin}/` }, sessionId);
        await loaded;
        const items = JSON.stringify(JSON.stringify(entry.items));
        await cdp.send(
          "Runtime.evaluate",
          { expression: `(() => { for (const [k, v] of JSON.parse(${items})) localStorage.setItem(k, v); })()` },
          sessionId,
        );
      }
    } finally {
      off();
      await cdp.send("Target.closeTarget", { targetId }).catch(() => undefined);
    }
  }

  private async allCookies(): Promise<HostCookie[]> {
    const { cookies } = (await this.cdp.send("Storage.getCookies", {})) as { cookies?: unknown[] };
    return (cookies ?? []).map(fromCdpCookie).filter((cookie): cookie is HostCookie => cookie !== null);
  }

  /** The person's own session: cookies without shared-login ones, storage, tabs. */
  async export(tabs: Iterable<StateTab>): Promise<HostState> {
    const cdp = this.cdp;
    const cookies = ownCookies(await this.allCookies(), this.shared);
    const live = new Map<string, Array<[string, string]>>();
    const tabList = [...tabs];
    for (const tab of tabList) {
      const origin = webOrigin(tab.url);
      if (!origin || live.has(origin)) continue;
      try {
        if (!tab.storageEnabled) {
          await cdp.send("DOMStorage.enable", {}, tab.sessionId);
          tab.storageEnabled = true;
        }
        const { entries } = (await cdp.send(
          "DOMStorage.getDOMStorageItems",
          { storageId: { securityOrigin: origin, isLocalStorage: true } },
          tab.sessionId,
        )) as { entries?: string[][] };
        const items = (entries ?? []).filter((e) => e.length === 2).map((e) => [e[0], e[1]] as [string, string]);
        live.set(origin, items);
        this.cache.set(origin, items);
      } catch {
        // A tab mid-navigation has no frame for its origin yet; its last known items stand.
      }
    }
    return {
      cookies,
      local_storage: exportLocalStorage(live, this.cache, this.visited.list()),
      tabs: tabList.map((tab) => ({ tab_id: tab.id, url: tab.url, title: tab.title })),
    };
  }

  /**
   * Signs the browser out of `site`: its cookies and every origin's storage.
   * Cookie deletion and per-origin clearing are page-session commands, so they
   * run on `pageSession` (the window anchor).
   */
  async forgetSite(site: string, pageSession: string, openUrls: readonly string[]): Promise<void> {
    const cdp = this.cdp;
    for (const cookie of (await this.allCookies()).filter((c) => cookieInSite(c.domain, site))) {
      await cdp.send(
        "Network.deleteCookies",
        {
          name: cookie.name,
          domain: cookie.domain,
          path: cookie.path,
          ...(cookie.partitionKey ? { partitionKey: cookie.partitionKey } : {}),
        },
        pageSession,
      );
    }
    const origins = new Set<string>([`https://${site}`, `https://www.${site}`, `http://${site}`]);
    for (const origin of [...this.visited.list(), ...this.cache.keys(), ...openUrls.map(webOrigin)]) {
      if (origin && originInSite(origin, site)) origins.add(origin);
    }
    for (const origin of origins) {
      await cdp.send("Storage.clearDataForOrigin", { origin, storageTypes: ORIGIN_STORAGE_TYPES }, pageSession);
      this.cache.delete(origin);
    }
    this.visited.forget((origin) => originInSite(origin, site));
    for (const key of [...this.shared.keys()]) {
      if (cookieInSite(key.split("\u0000")[1] ?? "", site)) this.shared.delete(key);
    }
  }

  /** The person's own cookies of `site` and its subdomains (never shared-login ones). */
  async siteCookies(site: string): Promise<HostCookie[]> {
    return (await this.allCookies()).filter(
      (cookie) => cookieInSite(cookie.domain, site) && !isSharedCookie(cookie, this.shared),
    );
  }
}
