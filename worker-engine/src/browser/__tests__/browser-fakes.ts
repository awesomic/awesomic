/** In-memory fakes of the browser store and a browser host, shared by the browser tests. */
import type { BrowserTabWire } from "@/shared/browser-contract.ts";
import type { BrowserHostClient, BrowserHostHealth, BrowserHostStartBody } from "../host-client.ts";
import {
  BrowserError,
  type BrowserHistoryEntry,
  type BrowserLoginSummary,
  type BrowserState,
  type BrowserStore,
} from "../service-contract.ts";

export const PROJECT_ID = "11111111-1111-4111-8111-111111111111";
export const USER_A = "22222222-2222-4222-8222-222222222222";
export const USER_B = "33333333-3333-4333-8333-333333333333";
export const TAB_1 = "44444444-4444-4444-8444-444444444444";

export function tab(overrides: Partial<BrowserTabWire> = {}): BrowserTabWire {
  return {
    tab_id: TAB_1,
    url: "https://example.com/",
    title: "Example Domain",
    favicon_url: null,
    loading: false,
    can_go_back: false,
    can_go_forward: false,
    agent_active_at: null,
    user_control_until: null,
    ...overrides,
  };
}

export function createFakeBrowserStore() {
  const states = new Map<string, BrowserState>();
  const active = new Map<string, Date>();
  const visits: Array<{ projectId: string; userId: string; url: string; title: string }> = [];
  const logins: BrowserLoginSummary[] = [];
  const sharedOwners = new Map<string, { owner_user_id: string; owner_name: string | null }>();
  let clock = () => new Date();
  const store: BrowserStore = {
    async loadState(projectId, userId) {
      return states.get(`${projectId}:${userId}`) ?? null;
    },
    async saveState(projectId, userId, state) {
      states.set(`${projectId}:${userId}`, state);
    },
    async touchActive(projectId, userId) {
      active.set(`${projectId}:${userId}`, clock());
    },
    async lastActiveAt(projectId) {
      let newest: Date | null = null;
      for (const [id, at] of active) if (id.startsWith(projectId) && (!newest || at > newest)) newest = at;
      return newest;
    },
    async loginsForStart() {
      return [];
    },
    async sharedLoginRecipients(_projectId, userIds) {
      return [...userIds];
    },
    async saveLogin(input) {
      const login: BrowserLoginSummary = {
        id: crypto.randomUUID(),
        site: input.site,
        scope: input.scope,
        project_id: input.scope === "project" ? input.projectId : null,
        owner_user_id: input.ownerUserId,
        owner_name: null,
        cookie_count: input.cookies.length,
        updated_at: new Date().toISOString(),
        is_mine: true,
      };
      logins.push(login);
      return login;
    },
    async sharedLoginOwner(projectId, userId, site) {
      const owner = sharedOwners.get(`${projectId}:${site}`);
      return owner && owner.owner_user_id !== userId ? owner : null;
    },
    async forgetSiteInState() {},
    async recordVisit(projectId, userId, url, title) {
      visits.push({ projectId, userId, url, title });
    },
    async searchHistory(projectId, userId, query, limit): Promise<BrowserHistoryEntry[]> {
      return visits
        .filter((visit) => visit.projectId === projectId && visit.userId === userId && visit.url.includes(query))
        .slice(0, limit)
        .map((visit) => ({ url: visit.url, title: visit.title, visited_at: new Date(0).toISOString() }));
    },
    async clearHistory(projectId, userId) {
      for (let i = visits.length - 1; i >= 0; i -= 1) {
        if (visits[i]?.projectId === projectId && visits[i]?.userId === userId) visits.splice(i, 1);
      }
    },
  };
  return {
    store,
    states,
    active,
    visits,
    logins,
    sharedOwners,
    setClock(next: () => Date) {
      clock = next;
    },
  };
}

/** A host that keeps each person's tabs in memory and records every call. */
export function createFakeHostClient(hostSessionId = "55555555-5555-4555-8555-555555555555") {
  const calls: string[] = [];
  const running = new Map<string, { tabs: BrowserTabWire[]; rules: string[] }>();
  const starts: Array<{ userId: string; body: BrowserHostStartBody }> = [];
  const need = (userId: string) => {
    const user = running.get(userId);
    if (!user) throw new BrowserError("browser_not_started", "not started");
    return user;
  };
  const client: BrowserHostClient = {
    baseUrl: "https://host.vercel.run/",
    async health(): Promise<BrowserHostHealth> {
      calls.push("health");
      return {
        host_session_id: hostSessionId,
        users: [...running].map(([user_id, user]) => ({ user_id, resolver_rules: user.rules })),
      };
    },
    async start(userId, body) {
      calls.push(`start:${userId}`);
      starts.push({ userId, body });
      const tabs =
        body.state?.tabs.map((saved) => tab({ tab_id: saved.tab_id, url: saved.url, title: saved.title })) ?? [];
      running.set(userId, { tabs, rules: body.resolver_rules });
      return { tabs };
    },
    async state(userId) {
      calls.push(`state:${userId}`);
      const user = need(userId);
      return {
        cookies: [],
        local_storage: [],
        tabs: user.tabs.map((t) => ({ tab_id: t.tab_id, url: t.url, title: t.title })),
      };
    },
    async stop(userId) {
      calls.push(`stop:${userId}`);
      running.delete(userId);
    },
    async forgetSite(userId, site) {
      calls.push(`forget:${userId}:${site}`);
    },
    async addSharedLogins(userId, logins) {
      calls.push(`shared:${userId}:${logins.map((login) => `${login.site}${login.shared ? "" : "(own)"}`).join(",")}`);
    },
    async listTabs(userId) {
      calls.push(`tabs:${userId}`);
      return need(userId).tabs;
    },
    async openTab(userId, url) {
      calls.push(`open:${userId}`);
      const opened = tab({ tab_id: crypto.randomUUID(), url, title: url });
      need(userId).tabs.push(opened);
      return opened;
    },
    async closeTab(userId, tabId) {
      calls.push(`close:${userId}`);
      const user = need(userId);
      user.tabs = user.tabs.filter((t) => t.tab_id !== tabId);
    },
    async navigate(userId, tabId, to) {
      calls.push(`navigate:${userId}`);
      const found = need(userId).tabs.find((t) => t.tab_id === tabId);
      if (!found) throw new BrowserError("browser_tab_not_found", "gone");
      if ("url" in to) found.url = to.url;
      return found;
    },
    async agent(userId, input) {
      calls.push(`agent:${userId}:${input.op}`);
      const user = need(userId);
      if (input.op === "open") {
        const opened = tab({ tab_id: crypto.randomUUID(), url: String(input.args.url), title: "Opened" });
        user.tabs.push(opened);
        return { tab: opened };
      }
      if (input.op === "screenshot")
        return { tab: user.tabs[0] ?? null, image_base64: Buffer.from("jpeg").toString("base64") };
      return { tab: user.tabs[0] ?? null, text: "snapshot" };
    },
    async siteCookies(userId, _tabId, site) {
      calls.push(`cookies:${userId}:${site}`);
      need(userId);
      return {
        site,
        cookies: [{ name: "sid", value: "v", domain: "example.com", path: "/", httpOnly: true, secure: true }],
      };
    },
    stream(userId, tabId) {
      calls.push(`stream:${userId}`);
      return { url: `wss://host.vercel.run/stream?tab=${tabId}`, protocol: "ticket" };
    },
  };
  return { client, calls, running, starts, hostSessionId };
}
